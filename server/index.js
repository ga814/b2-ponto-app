const express = require('express');
const cors = require('cors');
const path = require('path');
const fs = require('fs');
const db = require('./database');
const jornadaEngine = require('./jornadaEngine');
const {
    signSessionToken,
    verifyDownloadToken,
    attachAuth,
    requireAuth,
    requireAdmin,
    encontrarDonoDoAnexo,
    anexarUrlAssinada
} = require('./authSecurity');
let webpush = null;
try {
    webpush = require('web-push');
} catch (e) {
    console.warn('[WEB-PUSH] Pacote web-push não disponível:', e.message);
}

const app = express();
const PORT = process.env.PORT || 3060;
const APP_VERSION = '2026.12.10-v11';

app.use(cors());
app.use(express.json({ limit: '25mb' }));
app.use(attachAuth);

// BLOQUEIO DE ACESSO DIRETO A ARQUIVOS PRIVADOS (LGPD)
app.use('/folhas_pdf', (req, res) => {
    return res.status(403).json({
        error: 'Acesso direto bloqueado por privacidade (LGPD). Utilize o portal autenticado para visualizar seus documentos.'
    });
});

app.use(express.static(path.join(__dirname, '..', 'public'), {
    setHeaders: (res, filePath) => {
        if (filePath.endsWith('index.html') || filePath.endsWith('service-worker.js') || filePath.endsWith('manifest.json')) {
            res.setHeader('Cache-Control', 'no-cache, must-revalidate');
        }
    }
}));

// ========================================================
// SERVIÇO DE ANEXOS PERMANENTES (LOCAL + CLOUD DB)
// ========================================================
function getMimeTypeByExt(filename) {
    const ext = path.extname(String(filename || '')).toLowerCase();
    const map = {
        '.pdf': 'application/pdf',
        '.png': 'image/png',
        '.jpg': 'image/jpeg',
        '.jpeg': 'image/jpeg',
        '.webp': 'image/webp',
        '.gif': 'image/gif',
        '.svg': 'image/svg+xml',
        '.txt': 'text/plain; charset=utf-8',
        '.doc': 'application/msword',
        '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
        '.xls': 'application/vnd.ms-excel',
        '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
    };
    return map[ext] || 'application/octet-stream';
}

function getExtByMime(mime) {
    const m = String(mime || '').toLowerCase();
    if (m.includes('pdf')) return '.pdf';
    if (m.includes('png')) return '.png';
    if (m.includes('jpeg') || m.includes('jpg')) return '.jpg';
    if (m.includes('webp')) return '.webp';
    if (m.includes('gif')) return '.gif';
    return '';
}

function parseBase64Attachment(dataUrl, originalName, prefix = 'doc') {
    if (!dataUrl || typeof dataUrl !== 'string') return null;
    const match = dataUrl.match(/^data:([^;]+);base64,(.+)$/s);
    const mime = match ? match[1] : '';
    const rawBase64 = match ? match[2] : dataUrl.replace(/^data:[^,]+,/, '');
    const buffer = Buffer.from(rawBase64, 'base64');
    if (!buffer || buffer.length === 0) return null;

    let cleanOrig = path.basename(String(originalName || '')).replace(/[^a-zA-Z0-9._-]/g, '_');
    if (!cleanOrig || cleanOrig === '_') {
        cleanOrig = `${prefix}${getExtByMime(mime) || '.pdf'}`;
    } else if (!path.extname(cleanOrig) && getExtByMime(mime)) {
        cleanOrig += getExtByMime(mime);
    }
    const storedName = `${prefix}_${Date.now()}_${Math.random().toString(36).slice(2, 6)}_${cleanOrig}`;
    return { buffer, storedName, cleanOrig, mime: mime || getMimeTypeByExt(cleanOrig) };
}

app.get('/api/anexos/:filename', async (req, res) => {
    try {
        const safeName = path.basename(String(req.params.filename || '')).replace(/[^a-zA-Z0-9._-]/g, '_');
        if (!safeName) return res.status(400).send('Arquivo inválido.');

        // Autenticação obrigatória via link temporário assinado (dl_token) OU Bearer token
        let user = null;
        if (req.query.dl_token) {
            user = verifyDownloadToken(String(req.query.dl_token), safeName);
        }
        if (!user && req.auth) {
            user = req.auth;
        }
        if (!user) {
            return res.status(401).json({ error: 'Acesso não autorizado. Link expirado ou sessão inválida.' });
        }

        // Verificação estrita de propriedade no backend (LGPD)
        const ownerInfo = encontrarDonoDoAnexo(db.data, safeName);
        if (user.perfil !== 'admin') {
            if (!ownerInfo.found || ownerInfo.vinculoPendente || !ownerInfo.ownerId || ownerInfo.ownerId !== user.id) {
                return res.status(403).json({
                    error: 'Acesso negado: você só tem permissão para visualizar e baixar seus próprios documentos.'
                });
            }
        }

        let buf = await db.loadAttachment(safeName);
        if (!buf) {
            const folhaFallback = path.join(__dirname, '..', 'public', 'folhas_pdf', safeName);
            if (fs.existsSync(folhaFallback)) {
                buf = fs.readFileSync(folhaFallback);
            }
        }
        if (!buf) {
            return res.status(404).send('Documento não encontrado. Caso seja um envio antigo sem arquivo, solicite ao RH anexar novamente.');
        }

        const mime = getMimeTypeByExt(safeName);
        const disposition = req.query.download === '1' ? 'attachment' : 'inline';
        res.setHeader('Content-Type', mime);
        res.setHeader('Content-Disposition', `${disposition}; filename="${safeName}"`);
        res.setHeader('Cache-Control', 'private, no-store, max-age=0');
        res.setHeader('X-Content-Type-Options', 'nosniff');
        return res.send(buf);
    } catch (e) {
        console.error('[ANEXO] Erro ao servir arquivo:', e.message);
        return res.status(500).send('Erro ao abrir documento.');
    }
});

// ========================================================
// CONFIGURAÇÃO WEB PUSH (VAPID) + TEMPO REAL (SSE)
// ========================================================
let vapidKeys = null;
if (webpush) {
    try {
        if (process.env.VAPID_PUBLIC_KEY && process.env.VAPID_PRIVATE_KEY) {
            vapidKeys = {
                publicKey: process.env.VAPID_PUBLIC_KEY,
                privateKey: process.env.VAPID_PRIVATE_KEY
            };
        } else if (db.data.vapid_keys && db.data.vapid_keys.publicKey && db.data.vapid_keys.privateKey) {
            vapidKeys = db.data.vapid_keys;
        } else {
            vapidKeys = webpush.generateVAPIDKeys();
            db.data.vapid_keys = vapidKeys;
            db.save();
        }
        webpush.setVapidDetails('mailto:rh@b2energiasolar.com.br', vapidKeys.publicKey, vapidKeys.privateKey);
    } catch (e) {
        console.warn('[WEB-PUSH] Erro ao configurar VAPID:', e.message);
    }
}

const sseClients = new Set();

function broadcastEvent(eventType, payload = {}, target = 'all') {
    const msg = `event: ${eventType}\ndata: ${JSON.stringify({ ...payload, ts: Date.now() })}\n\n`;
    for (const client of sseClients) {
        try {
            const match =
                target === 'all' ||
                (target === 'admin' && client.perfil === 'admin') ||
                (client.colaborador_id === target);
            if (match) {
                client.res.write(msg);
            }
        } catch (e) {
            sseClients.delete(client);
        }
    }
}

async function enviarWebPush(destinatarioId, payload) {
    if (!webpush || !vapidKeys) return;
    if (!db.data.push_subscriptions || db.data.push_subscriptions.length === 0) return;

    const alvos = db.data.push_subscriptions.filter(sub => {
        if (destinatarioId === 'admin') return sub.perfil === 'admin';
        return sub.colaborador_id === destinatarioId;
    });

    if (alvos.length === 0) return;

    const jsonPayload = JSON.stringify({
        title: payload.titulo || 'B2 Ponto',
        body: payload.mensagem || '',
        tag: payload.tag || payload.tipo || 'b2-ponto',
        url: '/',
        requireInteraction: true
    });

    const invalidEndpoints = new Set();
    await Promise.all(alvos.map(async (item) => {
        try {
            await webpush.sendNotification(item.subscription, jsonPayload);
        } catch (err) {
            if (err.statusCode === 404 || err.statusCode === 410) {
                invalidEndpoints.add(item.subscription.endpoint);
            }
        }
    }));

    if (invalidEndpoints.size > 0) {
        db.data.push_subscriptions = db.data.push_subscriptions.filter(
            s => !invalidEndpoints.has(s.subscription?.endpoint)
        );
        db.save();
    }
}

function criarENotificar({ destinatario_id, tipo, titulo, mensagem, meta = {} }) {
    if (!db.data.notificacoes) db.data.notificacoes = [];
    const { dataBR, hora, timestamp } = getBrasiliaDateTime();
    const notif = {
        id: `notif_${Date.now()}_${Math.random().toString(36).substring(2, 6)}`,
        destinatario_id, // 'admin' ou colaborador_id
        tipo: tipo || 'sistema',
        titulo,
        mensagem,
        lida: false,
        criada_em: `${dataBR} às ${hora.slice(0, 5)}`,
        criado_em_iso: timestamp,
        meta
    };
    db.data.notificacoes.unshift(notif);
    if (db.data.notificacoes.length > 250) {
        db.data.notificacoes = db.data.notificacoes.slice(0, 250);
    }
    db.save();

    broadcastEvent('notificacao', notif, destinatario_id);
    enviarWebPush(destinatario_id, { titulo, mensagem, tipo, tag: notif.id }).catch(() => {});
    return notif;
}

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
    const diaSemanaNum = new Date(`${dataISO}T12:00:00`).getDay(); // 0=Dom .. 6=Sáb

    return { dataISO, dataBR, hora, diaSemanaNum, timestamp: now.toISOString(), now };
}

function formatDateBR(iso) {
    if (!iso || typeof iso !== 'string') return '';
    const p = iso.split('-');
    if (p.length !== 3) return iso;
    return `${p[2]}/${p[1]}/${p[0]}`;
}

function addDaysISO(iso, days) {
    const dt = new Date(`${iso}T12:00:00`);
    dt.setDate(dt.getDate() + (Number(days) || 0));
    const y = dt.getFullYear();
    const m = String(dt.getMonth() + 1).padStart(2, '0');
    const d = String(dt.getDate()).padStart(2, '0');
    return `${y}-${m}-${d}`;
}

// Verifica se o colaborador está em período de férias na data informada (manual OU férias aprovadas)
function verificarFeriasAtivas(colab, dataISO) {
    if (!colab) return { emFerias: false };

    // 1. Bloqueio manual pelo RH no cadastro do colaborador
    if (colab.em_ferias) {
        const ini = colab.ferias_inicio || null;
        const fim = colab.ferias_fim || null;
        const dentroPeriodo = (!ini && !fim) || ((!ini || dataISO >= ini) && (!fim || dataISO <= fim));
        if (dentroPeriodo) {
            return {
                emFerias: true,
                inicio: ini,
                fim: fim,
                inicioBR: formatDateBR(ini),
                fimBR: formatDateBR(fim),
                origem: 'rh_manual'
            };
        }
    }

    // 2. Solicitação de férias aprovada pelo RH
    const feriasAprovadas = (db.data.ferias_solicitacoes || []).filter(f => {
        const st = (f.status || '').toLowerCase();
        return f.colaborador_id === colab.id && (st === 'aprovada' || st === 'aprovado');
    });

    for (const f of feriasAprovadas) {
        if (!f.data_inicio) continue;
        const fim = f.data_fim || addDaysISO(f.data_inicio, Math.max(0, (parseInt(f.dias) || 30) - 1));
        if (dataISO >= f.data_inicio && dataISO <= fim) {
            return {
                emFerias: true,
                inicio: f.data_inicio,
                fim,
                inicioBR: formatDateBR(f.data_inicio),
                fimBR: formatDateBR(fim),
                origem: 'solicitacao_aprovada'
            };
        }
    }

    return { emFerias: false };
}

function isSemAlmoco(colab) {
    if (!colab) return false;
    if (typeof colab.sem_almoco === 'boolean') return colab.sem_almoco;
    return /estagi[aá]ri/i.test(colab.cargo || '');
}

function getHorarioPrevistoDia(colab, diaSemanaNum, dataISO = null) {
    const dt = dataISO || getBrasiliaDateTime().dataISO;
    const res = jornadaEngine.resolverEscalaColaborador(db.data, colab, dt);
    return {
        entrada: res.diaConfig?.entrada || '08:00',
        saida_final: res.diaConfig?.saida || (diaSemanaNum === 5 ? '17:00' : '17:30'),
        intervalo_minutos: Number(res.diaConfig?.intervalo_minutos ?? 60),
        trabalha: Boolean(res.isDiaUtilEscala),
        escala: res.escala,
        origem: res.origem
    };
}

// Verifica se há ponto obrigatório atrasado/pendente para o colaborador hoje
function verificarPendenciasObrigatorias(colab, dataISO, hora, diaSemanaNum) {
    if (!colab || colab.ativo === false) return null;
    if (colab.dispensado_ponto === true) return null; // Dispensado de bater ponto
    const ferias = verificarFeriasAtivas(colab, dataISO);
    if (ferias.emFerias) return null;
    const recesso = jornadaEngine.verificarRecessoAtivo(db.data, colab, dataISO);
    if (recesso) return null; // Durante recesso de fim de ano não exige ponto
    if (jornadaEngine.obterFeriadoNacional(dataISO)) return null;

    const previsto = getHorarioPrevistoDia(colab, diaSemanaNum, dataISO);
    if (!previsto.trabalha) return null; // Dia de descanso conforme escala vigente

    const pontosHoje = (db.data.pontos || [])
        .filter(p => p.colaborador_id === colab.id && p.data === dataISO)
        .sort((a, b) => a.horario.localeCompare(b.horario));

    const tipos = pontosHoje.map(p => p.tipo);
    const [h, m] = hora.split(':').map(Number);
    const minAtual = h * 60 + m;

    const [eh, em] = previsto.entrada.split(':').map(Number);
    const minEntradaPrev = eh * 60 + em;
    const [sh, sm] = previsto.saida_final.split(':').map(Number);
    const minSaidaPrev = sh * 60 + sm;

    const temSolicPendente = (db.data.solicitacoes_inclusao || []).some(
        s => s.colaborador_id === colab.id && s.data === dataISO && s.status === 'pendente'
    );

    // 1. Entrada obrigatória não registrada (tolerância de 10 min após horário previsto)
    if (!tipos.includes('entrada') && minAtual >= minEntradaPrev + 10) {
        return {
            etapa: 'entrada',
            titulo: 'Registro de Entrada Obrigatório Pendente',
            mensagem: temSolicPendente
                ? `Sua entrada das ${previsto.entrada} ainda não foi confirmada (há uma solicitação de inclusão em análise pelo RH).`
                : `O registro de ponto é obrigatório! Você ainda não registrou sua Entrada de hoje (previsto: ${previsto.entrada}).`,
            urgente: true,
            atrasoMinutos: minAtual - minEntradaPrev
        };
    }

    // 2. Se for estagiário / sem almoço: pula alertas de almoço e cobra apenas Saída Final
    if (isSemAlmoco(colab)) {
        const pEnt = pontosHoje.find(p => p.tipo === 'entrada');
        if (pEnt && !tipos.includes('saida_final')) {
            const [pEh, pEm] = pEnt.horario.split(':').map(Number);
            const metaEstagioMin = Math.round(((colab.carga_horaria || 30) / 5) * 60); // 6h padrão
            const minSaidaEstagio = Math.max(minSaidaPrev, pEh * 60 + pEm + metaEstagioMin);
            if (minAtual >= minSaidaEstagio + 15) {
                return {
                    etapa: 'saida_final',
                    titulo: 'Saída Final Não Registrada',
                    mensagem: 'Seu expediente de estágio já encerrou. Não esqueça de registrar sua Saída Final obrigatória.',
                    urgente: true,
                    atrasoMinutos: minAtual - minSaidaEstagio
                };
            }
        }
        return null;
    }

    // 2. Saída para almoço pendente após 13:30
    if (tipos.includes('entrada') && !tipos.includes('saida_almoco') && minAtual >= 13 * 60 + 30) {
        return {
            etapa: 'saida_almoco',
            titulo: 'Saída para Almoço Pendente',
            mensagem: 'O intervalo de almoço de 1h é obrigatório pela CLT. Registre sua Saída para Almoço.',
            urgente: true,
            atrasoMinutos: minAtual - (13 * 60 + 30)
        };
    }

    // 3. Retorno de almoço pendente após 70 min da saída
    const pSaidaAlm = pontosHoje.find(p => p.tipo === 'saida_almoco');
    if (pSaidaAlm && !tipos.includes('retorno_almoco')) {
        const [ah, am] = pSaidaAlm.horario.split(':').map(Number);
        const minSaidaAlm = ah * 60 + am;
        if (minAtual >= minSaidaAlm + 70) {
            return {
                etapa: 'retorno_almoco',
                titulo: 'Retorno do Almoço Pendente',
                mensagem: `Seu intervalo de 1h já terminou (saída às ${pSaidaAlm.horario.slice(0, 5)}). Registre seu Retorno do Almoço agora.`,
                urgente: true,
                atrasoMinutos: minAtual - (minSaidaAlm + 60)
            };
        }
    }

    // 4. Saída final não registrada após 15 min do fim do expediente
    if (tipos.includes('retorno_almoco') && !tipos.includes('saida_final') && minAtual >= minSaidaPrev + 15) {
        return {
            etapa: 'saida_final',
            titulo: 'Saída Final Não Registrada',
            mensagem: `Seu expediente previsto encerrou às ${previsto.saida_final}. Não esqueça de registrar sua Saída Final obrigatória.`,
            urgente: true,
            atrasoMinutos: minAtual - minSaidaPrev
        };
    }

    return null;
}

// ========================================================
// ENDPOINTS DE VERSÃO, TEMPO REAL (SSE), NOTIFICAÇÕES E PUSH
// ========================================================
app.get('/api/version', (req, res) => {
    res.json({ version: APP_VERSION, serverTime: getBrasiliaDateTime().timestamp });
});

app.get('/api/events', (req, res) => {
    const { colaborador_id, perfil } = req.query;
    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('X-Accel-Buffering', 'no');
    res.flushHeaders?.();

    const client = { res, colaborador_id: colaborador_id || null, perfil: perfil || 'colaborador' };
    sseClients.add(client);

    res.write(`event: connected\ndata: ${JSON.stringify({ version: APP_VERSION, status: 'online' })}\n\n`);

    const ping = setInterval(() => {
        try {
            res.write(': ping\n\n');
        } catch (e) {
            clearInterval(ping);
            sseClients.delete(client);
        }
    }, 25000);

    req.on('close', () => {
        clearInterval(ping);
        sseClients.delete(client);
    });
});

app.get('/api/push/vapid-public-key', (req, res) => {
    res.json({ publicKey: vapidKeys ? vapidKeys.publicKey : null });
});

app.post('/api/push/subscribe', (req, res) => {
    const { colaborador_id, perfil, subscription } = req.body;
    if (!subscription || !subscription.endpoint) {
        return res.status(400).json({ error: 'Subscription inválida.' });
    }
    if (!db.data.push_subscriptions) db.data.push_subscriptions = [];
    db.data.push_subscriptions = db.data.push_subscriptions.filter(
        s => s.subscription?.endpoint !== subscription.endpoint
    );
    db.data.push_subscriptions.push({
        colaborador_id: colaborador_id || null,
        perfil: perfil || 'colaborador',
        subscription,
        criado_em: getBrasiliaDateTime().timestamp
    });
    db.save();
    res.json({ success: true, mensagem: 'Notificações ativadas com sucesso neste dispositivo!' });
});

app.get('/api/notificacoes', (req, res) => {
    const { colaborador_id, perfil } = req.query;
    const todas = db.data.notificacoes || [];
    const filtradas = todas.filter(n => {
        if (perfil === 'admin') {
            return n.destinatario_id === 'admin' || (colaborador_id && n.destinatario_id === colaborador_id);
        }
        return colaborador_id && n.destinatario_id === colaborador_id;
    }).slice(0, 50);

    const naoLidas = filtradas.filter(n => !n.lida).length;
    res.json({ naoLidas, notificacoes: filtradas });
});

app.post('/api/notificacoes/marcar-lidas', (req, res) => {
    const { colaborador_id, perfil, notificacao_id } = req.body;
    if (!db.data.notificacoes) db.data.notificacoes = [];

    db.data.notificacoes.forEach(n => {
        if (notificacao_id) {
            if (n.id === notificacao_id) n.lida = true;
        } else {
            const pertence = perfil === 'admin'
                ? (n.destinatario_id === 'admin' || n.destinatario_id === colaborador_id)
                : (n.destinatario_id === colaborador_id);
            if (pertence) n.lida = true;
        }
    });
    db.save();
    res.json({ success: true });
});

// RH cobrar ponto pendente manualmente agora
app.post('/api/rh/notificar-ponto-pendente', (req, res) => {
    const { colaborador_id, mensagem, gestor_nome } = req.body;
    const colab = db.data.colaboradores.find(c => c.id === colaborador_id);
    if (!colab) return res.status(404).json({ error: 'Colaborador não encontrado.' });

    const notif = criarENotificar({
        destinatario_id: colab.id,
        tipo: 'ponto_pendente',
        titulo: '⚠️ Aviso de Ponto Obrigatório (RH)',
        mensagem: mensagem || `${gestor_nome || 'O RH'} solicitou o registro imediato do seu ponto de hoje. Acesse o B2 Ponto agora.`,
        meta: { enviado_por: gestor_nome || 'RH' }
    });
    res.json({ success: true, notificacao: notif, mensagem: `Notificação enviada para ${colab.nome}!` });
});

// 1. Autenticação
app.post('/api/auth/login', (req, res) => {
    const { cpf, senha } = req.body;
    if (!cpf || !senha) {
        return res.status(400).json({ error: 'CPF e senha são obrigatórios.' });
    }

    const cleanCpf = cpf.replace(/\D/g, '');
    const cleanSenha = senha.replace(/\D/g, '');

    const userByCpf = db.data.colaboradores.find(c => {
        const cCpf = c.cpf.replace(/\D/g, '');
        return cCpf === cleanCpf || c.cpf === cpf;
    });

    if (userByCpf && userByCpf.ativo === false) {
        return res.status(403).json({
            error: '⛔ Acesso bloqueado: este usuário foi desativado/desligado pelo RH.',
            usuario_desativado: true
        });
    }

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
        return matchCpf && matchSenha && c.ativo !== false;
    });

    if (!user) {
        return res.status(401).json({ error: 'CPF ou senha incorretos. (Dica: No primeiro acesso, a senha é o seu CPF).' });
    }

    const precisaTrocarSenha = user.primeiro_acesso || user.senha === cleanCpf || user.senha === user.cpf;
    const precisaAtualizarCadastro = !user.dados_atualizados;
    const { senha: _, ...safeUser } = user;
    const token = signSessionToken(user);

    res.json({ 
        success: true, 
        token,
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
    const { dataBR, hora } = getBrasiliaDateTime();
    const carimbo = `${dataBR} às ${hora.slice(0, 5)}`;
    user.dados_atualizados = true;
    user.atualizado_em = carimbo;
    user.atualizado_pelo_colaborador = true;
    user.atualizado_pelo_colaborador_em = carimbo;

    db.save();

    criarENotificar({
        destinatario_id: 'admin',
        tipo: 'cadastro',
        titulo: '📝 Dados Atualizados pelo Colaborador',
        mensagem: `${user.nome} atualizou os dados cadastrais em ${carimbo}.`,
        meta: { colaborador_id: user.id, atualizado_em: carimbo }
    });
    broadcastEvent('colaborador_atualizado', { colaborador_id: user.id }, 'all');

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

// 2. Status de Hoje do Colaborador (com validações de regras, férias, desligamento e ponto obrigatório)
app.get('/api/colaborador/:id/hoje', (req, res) => {
    const { id } = req.params;
    const { dataISO, hora, diaSemanaNum } = getBrasiliaDateTime();

    const colabInfo = db.data.colaboradores.find(c => c.id === id);
    if (!colabInfo) {
        return res.status(404).json({ error: 'Colaborador não encontrado.' });
    }
    if (colabInfo.ativo === false) {
        return res.status(403).json({
            error: '⛔ Usuário desativado/desligado pelo RH. Acesso encerrado.',
            usuario_desativado: true
        });
    }

    const feriasInfo = verificarFeriasAtivas(colabInfo, dataISO);
    const recessoInfo = jornadaEngine.verificarRecessoAtivo(db.data, colabInfo, dataISO);
    const escalaRes = jornadaEngine.resolverEscalaColaborador(db.data, colabInfo, dataISO);

    const pontosHoje = db.data.pontos
        .filter(p => p.colaborador_id === id && p.data === dataISO)
        .sort((a, b) => a.horario.localeCompare(b.horario));

    const tiposRegistrados = pontosHoje.map(p => p.tipo);
    const semAlmoco = escalaRes.semAlmoco;

    // Próximo tipo esperado
    let proximoTipo = 'entrada';
    if (semAlmoco) {
        if (!tiposRegistrados.includes('entrada')) proximoTipo = 'entrada';
        else if (!tiposRegistrados.includes('saida_final')) proximoTipo = 'saida_final';
        else proximoTipo = 'concluido';
    } else {
        if (!tiposRegistrados.includes('entrada')) proximoTipo = 'entrada';
        else if (!tiposRegistrados.includes('saida_almoco')) proximoTipo = 'saida_almoco';
        else if (!tiposRegistrados.includes('retorno_almoco')) proximoTipo = 'retorno_almoco';
        else if (!tiposRegistrados.includes('saida_final')) proximoTipo = 'saida_final';
        else proximoTipo = 'concluido';
    }

    // Regra 1: Trava de Entrada após horário limite contratual conforme escala vigente (30 min de tolerância)
    const [h, m] = hora.split(':').map(Number);
    const minutoAtual = h * 60 + m;
    const horaEntradaPadrao = escalaRes.diaConfig?.entrada || '08:00';
    const [ehP, emP] = horaEntradaPadrao.split(':').map(Number);
    const limiteEntrada = ehP * 60 + emP + 30; // 30 min de tolerância

    let entradaTravada = false;
    if (!feriasInfo.emFerias && !recessoInfo && escalaRes.isDiaUtilEscala && !tiposRegistrados.includes('entrada') && minutoAtual > limiteEntrada) {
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

    // Regra 4: Trava de Saída Final após as 18:15 (exige solicitação de inclusão com motivo da saída depois do horário)
    const [hS, mS, sS = 0] = hora.split(':').map(Number);
    const apos1815 = (hS > 18) || (hS === 18 && mS > 15) || (hS === 18 && mS === 15 && sS > 0);
    const podeBaterSaidaFinal = semAlmoco
        ? tiposRegistrados.includes('entrada')
        : tiposRegistrados.includes('retorno_almoco');
    let saidaFinalTravada = false;
    if (!feriasInfo.emFerias && !tiposRegistrados.includes('saida_final') && podeBaterSaidaFinal && apos1815) {
        saidaFinalTravada = true;
    }

    // Solicitações de inclusão pendentes de hoje
    const solicitacaoEntradaPendente = db.data.solicitacoes_inclusao.find(s => s.colaborador_id === id && s.data === dataISO && s.status === 'pendente' && (s.tipo || 'entrada') === 'entrada');
    const solicitacaoSaidaPendente = db.data.solicitacoes_inclusao.find(s => s.colaborador_id === id && s.data === dataISO && s.status === 'pendente' && s.tipo === 'saida_final');
    const solicitacaoHoje = solicitacaoSaidaPendente || solicitacaoEntradaPendente || null;
    const pendenciaObrigatoria = verificarPendenciasObrigatorias(colabInfo, dataISO, hora, diaSemanaNum);

    res.json({
        dataAtual: dataISO,
        horaAtual: hora,
        pontosHoje,
        tiposRegistrados,
        proximoTipo,
        entradaTravada,
        saidaFinalTravada,
        almocoLiberado,
        motivoBloqueioAlmoco,
        retornoAlmocoBloqueado,
        minutosRestantesAlmoco,
        horaLiberacaoRetorno,
        motivoBloqueioRetornoAlmoco,
        solicitacaoPendente: solicitacaoHoje,
        solicitacaoEntradaPendente: solicitacaoEntradaPendente || null,
        solicitacaoSaidaPendente: solicitacaoSaidaPendente || null,
        emFerias: feriasInfo.emFerias,
        feriasInfo,
        emRecesso: Boolean(recessoInfo),
        recessoInfo,
        escalaAtual: {
            id: escalaRes.escala.id,
            nome: escalaRes.escala.nome,
            origem: escalaRes.origem,
            carga_horaria_semanal: escalaRes.escala.carga_horaria_semanal,
            vigencia_inicio: escalaRes.vigencia_inicio,
            horarioHoje: escalaRes.diaConfig
        },
        semAlmoco,
        dispensadoPonto: Boolean(colabInfo.dispensado_ponto),
        pontoObrigatorio: !colabInfo.dispensado_ponto && !recessoInfo && !feriasInfo.emFerias,
        pendenciaObrigatoria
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

    // REGRA 0A: Usuário desativado/desligado não pode registrar ponto
    if (colab.ativo === false) {
        return res.status(403).json({
            error: '⛔ Usuário desativado/desligado pelo RH. Não é permitido registrar ponto.',
            usuario_desativado: true
        });
    }

    const { dataISO, hora, timestamp } = getBrasiliaDateTime();

    // REGRA 0B: Colaborador em período de FÉRIAS fica bloqueado de bater ponto
    const feriasInfo = verificarFeriasAtivas(colab, dataISO);
    if (feriasInfo.emFerias) {
        const periodoTxt = (feriasInfo.inicioBR && feriasInfo.fimBR)
            ? ` (${feriasInfo.inicioBR} a ${feriasInfo.fimBR})`
            : '';
        return res.status(403).json({
            error: `🏖️ Ponto bloqueado: você está em período de férias${periodoTxt}. Bom descanso!`,
            em_ferias: true,
            feriasInfo
        });
    }

    const [h, m] = hora.split(':').map(Number);
    const minutoAtual = h * 60 + m;

    const pontosHoje = db.data.pontos.filter(p => p.colaborador_id === colaborador_id && p.data === dataISO);

    // REGRA 2: Não conseguir bater o mesmo ponto mais de uma vez
    const pontoExistente = pontosHoje.find(p => p.tipo === tipo);
    if (pontoExistente) {
        return res.status(400).json({ error: `Você já registrou este ponto hoje às ${pontoExistente.horario}. Não é permitido bater o mesmo ponto duas vezes.` });
    }

    // REGRA 3: Trava de horário de Entrada (Tolerância de 30 min sobre horário de entrada conforme escala vigente)
    const escalaResBater = jornadaEngine.resolverEscalaColaborador(db.data, colab, dataISO);
    if (tipo === 'entrada' && escalaResBater.isDiaUtilEscala) {
        const horaEntradaPadrao = escalaResBater.diaConfig?.entrada || '08:00';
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

    const semAlmoco = escalaResBater.semAlmoco;
    if (semAlmoco && (tipo === 'saida_almoco' || tipo === 'retorno_almoco')) {
        return res.status(400).json({ error: '🎓 Jornada de Estagiário / Sem Almoço: registre apenas Entrada e Saída Final.' });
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
        if (semAlmoco) {
            if (!pontosHoje.some(p => p.tipo === 'entrada')) {
                return res.status(400).json({ error: 'Você precisa registrar a Entrada antes de bater a Saída Final.' });
            }
        } else if (!pontosHoje.some(p => p.tipo === 'retorno_almoco')) {
            return res.status(400).json({ error: 'Você precisa registrar o Retorno do Almoço antes de bater a Saída Final.' });
        }

        // REGRA 6: Após as 18:15 a saída final exige solicitação de inclusão informando o motivo da saída depois do horário
        const [hS, mS, sS = 0] = hora.split(':').map(Number);
        const apos1815 = (hS > 18) || (hS === 18 && mS > 15) || (hS === 18 && mS === 15 && sS > 0);
        if (apos1815) {
            return res.status(400).json({
                error: '⚠️ Horário limite de saída excedido (após 18:15). A batida direta está bloqueada. Envie uma solicitação de inclusão de batida ao RH informando o motivo da saída depois do horário.',
                travado_rh: true,
                tipo_travado: 'saida_final'
            });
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

    broadcastEvent('ponto_atualizado', { colaborador_id, tipo, horario: hora, data: dataISO }, 'all');

    res.json({
        success: true,
        ponto: novoPonto,
        mensagem: 'Ponto registrado com sucesso!'
    });
});

// 4. Solicitação de Inclusão de Ponto pelo Colaborador (quando travado após limite de entrada ou saída após 18:15)
// O horário gravado é o horário EXATO do momento da solicitação, sem alteração!
app.post('/api/colaborador/solicitar-inclusao', (req, res) => {
    const { colaborador_id, motivo, tipo } = req.body;
    if (!colaborador_id || !motivo) {
        return res.status(400).json({ error: 'Colaborador e motivo são obrigatórios.' });
    }

    const tipoSolic = tipo === 'saida_final' ? 'saida_final' : 'entrada';

    const colab = db.data.colaboradores.find(c => c.id === colaborador_id);
    if (!colab) return res.status(404).json({ error: 'Colaborador não encontrado.' });
    if (colab.ativo === false) {
        return res.status(403).json({ error: '⛔ Usuário desativado/desligado pelo RH.', usuario_desativado: true });
    }

    const { dataISO, dataBR, hora, timestamp } = getBrasiliaDateTime();
    const feriasInfo = verificarFeriasAtivas(colab, dataISO);
    if (feriasInfo.emFerias) {
        return res.status(403).json({ error: '🏖️ Você está em período de férias. Não é possível solicitar inclusão de ponto.' });
    }

    const solicitacao = {
        id: `solic_${Date.now()}`,
        colaborador_id,
        colaborador_nome: colab.nome,
        colaborador_cpf: colab.cpf,
        tipo: tipoSolic,
        data: dataISO,
        horario_solicitado: hora, // Horário exato real sem modificação!
        timestamp,
        motivo,
        status: 'pendente',
        criado_em: `${dataBR} às ${hora}`
    };

    db.data.solicitacoes_inclusao.push(solicitacao);
    db.save();

    const isSaida = tipoSolic === 'saida_final';
    criarENotificar({
        destinatario_id: 'admin',
        tipo: 'inclusao',
        titulo: isSaida ? '📩 Solicitação de Saída Após 18:15' : '📩 Nova Solicitação de Inclusão de Ponto',
        mensagem: isSaida
            ? `${colab.nome} solicitou inclusão de SAÍDA FINAL às ${hora.slice(0, 5)} (após 18:15). Motivo: "${motivo}"`
            : `${colab.nome} solicitou inclusão de entrada às ${hora.slice(0, 5)}. Motivo: "${motivo}"`,
        meta: { solicitacao_id: solicitacao.id, colaborador_id, tipo: tipoSolic }
    });
    broadcastEvent('solicitacao_nova', { tipo: 'inclusao', solicitacao }, 'admin');
    broadcastEvent('ponto_atualizado', { colaborador_id }, colaborador_id);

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
    if (colab.ativo === false) return res.status(403).json({ error: '⛔ Usuário desativado pelo RH.' });

    const qtdDias = parseInt(dias) || 30;
    const data_fim = data_inicio ? addDaysISO(data_inicio, Math.max(0, qtdDias - 1)) : null;

    const nova = {
        id: `ferias_${Date.now()}`,
        colaborador_id,
        colaborador_nome: colab.nome,
        data_inicio,
        data_fim,
        dias: qtdDias,
        observacao: observacao || '',
        status: 'Pendente RH',
        solicitado_em: getBrasiliaDateTime().dataBR
    };

    db.data.ferias_solicitacoes.push(nova);
    db.save();

    criarENotificar({
        destinatario_id: 'admin',
        tipo: 'ferias',
        titulo: '🏖️ Novo Pedido de Férias',
        mensagem: `${colab.nome} solicitou ${qtdDias} dias de férias (${formatDateBR(data_inicio)} a ${formatDateBR(data_fim)}).`,
        meta: { ferias_id: nova.id, colaborador_id }
    });
    broadcastEvent('solicitacao_nova', { tipo: 'ferias', ferias: nova }, 'admin');

    res.json({ success: true, ferias: nova });
});

// 6. Módulo Atestados Médicos
app.post('/api/colaborador/atestado', async (req, res) => {
    const { colaborador_id, data_inicio, dias, motivo, anexo_base64, nome_arquivo } = req.body;
    const colab = db.data.colaboradores.find(c => c.id === colaborador_id);
    if (!colab) return res.status(404).json({ error: 'Colaborador não encontrado.' });
    if (colab.ativo === false) return res.status(403).json({ error: '⛔ Usuário desativado pelo RH.' });

    let arquivo_nome = nome_arquivo || 'atestado_medico.pdf';
    let arquivo_url = null;
    let arquivo_armazenado = null;

    if (anexo_base64) {
        try {
            const parsed = parseBase64Attachment(anexo_base64, nome_arquivo, 'atestado');
            if (parsed) {
                arquivo_armazenado = await db.saveAttachment(parsed.storedName, parsed.buffer);
                arquivo_nome = parsed.cleanOrig;
                arquivo_url = `/api/anexos/${arquivo_armazenado}`;
            }
        } catch (err) {
            console.error('[ATESTADO] Erro ao salvar anexo:', err.message);
        }
    }

    const atestado = {
        id: `atest_${Date.now()}`,
        colaborador_id,
        colaborador_nome: colab.nome,
        data_inicio,
        dias: dias || 1,
        motivo,
        arquivo_nome,
        arquivo_armazenado,
        arquivo_url,
        status: 'Pendente de Análise',
        enviado_em: getBrasiliaDateTime().dataBR
    };

    db.data.atestados.push(atestado);
    db.save();

    criarENotificar({
        destinatario_id: 'admin',
        tipo: 'atestado',
        titulo: '🏥 Novo Atestado Médico Recebido',
        mensagem: `${colab.nome} enviou atestado de ${atestado.dias} dia(s) (${formatDateBR(data_inicio)}). Motivo: ${motivo || 'Não informado'}`,
        meta: { atestado_id: atestado.id, colaborador_id }
    });
    broadcastEvent('solicitacao_nova', { tipo: 'atestado', atestado }, 'admin');

    res.json({ success: true, atestado, mensagem: 'Atestado médico enviado ao RH com sucesso!' });
});

app.get('/api/colaborador/:id/atestados', requireAuth, (req, res) => {
    if (req.auth.perfil !== 'admin' && req.auth.id !== req.params.id) {
        return res.status(403).json({ error: 'Acesso negado: você só pode consultar seus próprios atestados.' });
    }
    const list = (db.data.atestados || [])
        .filter(a => a.colaborador_id === req.params.id && !a.vinculo_pendente)
        .map(a => anexarUrlAssinada(a, req.auth));
    res.json(list);
});

// 7. Módulo Documentos do Colaborador (Holerites, Certificados, Assinados) — PRIVACIDADE ESTRITA LGPD
app.get('/api/colaborador/:id/documentos', requireAuth, (req, res) => {
    const { id } = req.params;
    if (req.auth.perfil !== 'admin' && req.auth.id !== id) {
        return res.status(403).json({ error: 'Acesso negado: você só pode visualizar e baixar seus próprios documentos.' });
    }
    const holerites = (db.data.holerites || [])
        .filter(h => h.colaborador_id === id && !h.vinculo_pendente)
        .map(h => anexarUrlAssinada(h, req.auth));
    const certificados = (db.data.certificados || [])
        .filter(c => c.colaborador_id === id && !c.vinculo_pendente)
        .map(c => anexarUrlAssinada(c, req.auth));
    const documentos = (db.data.documentos_assinados || [])
        .filter(d => d.colaborador_id === id && !d.vinculo_pendente)
        .map(d => anexarUrlAssinada(d, req.auth));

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
    const ativos = db.data.colaboradores.filter(c => c.ativo !== false);
    const totalAtivos = ativos.length;
    const emFerias = ativos.filter(c => verificarFeriasAtivas(c, dataISO).emFerias).length;
    const dispensados = ativos.filter(c => c.dispensado_ponto === true && !verificarFeriasAtivas(c, dataISO).emFerias).length;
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

    const incPendentes = (db.data.solicitacoes_inclusao || []).filter(s => s.status === 'pendente').length;
    const ferPendentes = (db.data.ferias_solicitacoes || []).filter(f => (f.status || '').toLowerCase().includes('pendente')).length;
    const atePendentes = (db.data.atestados || []).filter(a => (a.status || '').toLowerCase().includes('pendente')).length;
    const solicitacoesPendentes = incPendentes + ferPendentes + atePendentes;

    res.json({
        dataAtual: dataISO,
        totalAtivos,
        emFerias,
        dispensados,
        totalPresentes,
        emAlmoco,
        pendentes: Math.max(0, totalAtivos - emFerias - dispensados - totalPresentes),
        solicitacoesPendentes,
        detalhesPendentes: { inclusoes: incPendentes, ferias: ferPendentes, atestados: atePendentes },
        ultimosRegistros: pontosHoje.slice(-15).reverse()
    });
});

app.get('/api/gestao/pontos-dia', (req, res) => {
    const { dataISO, hora, diaSemanaNum } = getBrasiliaDateTime();
    const dataFiltro = req.query.data || dataISO;
    const isHoje = dataFiltro === dataISO;
    const colaboradores = db.data.colaboradores.filter(c => c.ativo !== false);
    const pontosData = db.data.pontos.filter(p => p.data === dataFiltro);

    const relatorio = colaboradores.map(c => {
        const pts = pontosData.filter(p => p.colaborador_id === c.id);
        const getPonto = (tipo) => pts.find(p => p.tipo === tipo);
        const feriasInfo = verificarFeriasAtivas(c, dataFiltro);
        const recessoInfo = jornadaEngine.verificarRecessoAtivo(db.data, c, dataFiltro);
        const escalaRes = jornadaEngine.resolverEscalaColaborador(db.data, c, dataFiltro);
        const pendencia = isHoje ? verificarPendenciasObrigatorias(c, dataISO, hora, diaSemanaNum) : null;
        const semAlmoco = escalaRes.semAlmoco;
        const completoHoje = semAlmoco
            ? (Boolean(getPonto('entrada')) && Boolean(getPonto('saida_final')))
            : (pts.length === 4);

        let status = pts.length === 0 ? 'Sem registro' : completoHoje ? 'Completo' : 'Em andamento';
        if (recessoInfo) {
            status = 'RECESSO DE FIM DE ANO';
        } else if (feriasInfo.emFerias) {
            status = 'Em Férias';
        } else if (c.dispensado_ponto && pts.length === 0) {
            status = 'Dispensado';
        } else if (pendencia && pts.length === 0) {
            status = 'Pendente';
        }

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
            emFerias: feriasInfo.emFerias,
            feriasInfo,
            emRecesso: Boolean(recessoInfo),
            recessoInfo,
            escalaNome: escalaRes.escala?.nome || null,
            escalaCargaSemanal: escalaRes.escala?.carga_horaria_semanal || c.carga_horaria,
            semAlmoco,
            dispensadoPonto: Boolean(c.dispensado_ponto),
            pendenciaObrigatoria: pendencia,
            status
        };
    });

    res.json({ data: dataFiltro, colaboradores: relatorio });
});

// 11. RH - Aprovações de Solicitações de Ponto, Férias e Atestados
app.get('/api/rh/solicitacoes', (req, res) => {
    res.json(db.data.solicitacoes_inclusao || []);
});

app.get('/api/rh/pedidos-pendentes', (req, res) => {
    const inclusoes = (db.data.solicitacoes_inclusao || []).filter(s => s.status === 'pendente');
    const ferias = (db.data.ferias_solicitacoes || []).filter(f => (f.status || '').toLowerCase().includes('pendente'));
    const atestados = (db.data.atestados || []).filter(a => (a.status || '').toLowerCase().includes('pendente'));
    res.json({
        inclusoes,
        ferias,
        atestados,
        totalPendentes: inclusoes.length + ferias.length + atestados.length
    });
});

app.post('/api/rh/aprovar-solicitacao', (req, res) => {
    const { solicitacao_id, aprovar = true, gestor_nome } = req.body;
    const solic = db.data.solicitacoes_inclusao.find(s => s.id === solicitacao_id);
    if (!solic) return res.status(404).json({ error: 'Solicitação não encontrada.' });

    const { dataBR, hora } = getBrasiliaDateTime();
    solic.aprovado_por = gestor_nome || 'RH';
    solic.respondido_em = `${dataBR} às ${hora.slice(0, 5)}`;

    if (aprovar === false) {
        solic.status = 'recusada';
        db.save();

        criarENotificar({
            destinatario_id: solic.colaborador_id,
            tipo: 'inclusao',
            titulo: '❌ Solicitação de Inclusão Recusada',
            mensagem: `Sua solicitação de inclusão (${solic.horario_solicitado}) foi recusada por ${solic.aprovado_por}. Procure o RH.`,
            meta: { solicitacao_id: solic.id }
        });
        broadcastEvent('ponto_atualizado', { colaborador_id: solic.colaborador_id }, 'all');
        return res.json({ success: true, status: 'recusada' });
    }

    solic.status = 'aprovada';

    const isSaidaSolic = solic.tipo === 'saida_final';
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
        local_nome: isSaidaSolic ? 'Inclusão Aprovada pelo RH (Saída após 18:15)' : 'Inclusão Aprovada pelo RH (Atraso)',
        dentro_do_raio: true,
        editado_manual: true,
        motivo_manual: solic.motivo,
        ajustado_por: solic.aprovado_por,
        ajustado_em: `${dataBR} às ${hora.slice(0, 5)}`,
        aprovado_por: solic.aprovado_por
    };

    novoPonto.hash_comprovante = db.generateHash(novoPonto);
    db.data.pontos.push(novoPonto);
    db.save();

    criarENotificar({
        destinatario_id: solic.colaborador_id,
        tipo: 'inclusao',
        titulo: '✅ Inclusão de Ponto Aprovada',
        mensagem: isSaidaSolic
            ? `Seu pedido de saída final às ${solic.horario_solicitado} foi aprovado por ${solic.aprovado_por}.`
            : `Seu pedido de entrada às ${solic.horario_solicitado} foi aprovado por ${solic.aprovado_por}.`,
        meta: { ponto_id: novoPonto.id }
    });
    broadcastEvent('ponto_atualizado', { colaborador_id: solic.colaborador_id }, 'all');

    res.json({ success: true, ponto: novoPonto });
});

app.post('/api/rh/responder-ferias', (req, res) => {
    const { ferias_id, aprovar, gestor_nome } = req.body;
    const item = (db.data.ferias_solicitacoes || []).find(f => f.id === ferias_id);
    if (!item) return res.status(404).json({ error: 'Pedido de férias não encontrado.' });

    const { dataBR, hora } = getBrasiliaDateTime();
    item.status = aprovar ? 'Aprovada' : 'Recusada';
    item.respondido_por = gestor_nome || 'RH';
    item.respondido_em = `${dataBR} às ${hora.slice(0, 5)}`;

    const colab = db.data.colaboradores.find(c => c.id === item.colaborador_id);
    if (aprovar && colab) {
        const fim = item.data_fim || addDaysISO(item.data_inicio, Math.max(0, (parseInt(item.dias) || 30) - 1));
        item.data_fim = fim;
        colab.em_ferias = true;
        colab.ferias_inicio = item.data_inicio;
        colab.ferias_fim = fim;
    }

    db.save();

    criarENotificar({
        destinatario_id: item.colaborador_id,
        tipo: 'ferias',
        titulo: aprovar ? '🏖️ Férias Aprovadas pelo RH' : '❌ Pedido de Férias Recusado',
        mensagem: aprovar
            ? `Suas férias de ${formatDateBR(item.data_inicio)} a ${formatDateBR(item.data_fim)} foram aprovadas! O registro de ponto ficará bloqueado durante esse período.`
            : `Seu pedido de férias (${formatDateBR(item.data_inicio)}) foi recusado por ${item.respondido_por}.`,
        meta: { ferias_id: item.id }
    });
    broadcastEvent('colaborador_atualizado', { colaborador_id: item.colaborador_id }, 'all');

    res.json({ success: true, ferias: item });
});

app.post('/api/rh/responder-atestado', (req, res) => {
    const { atestado_id, aprovar, gestor_nome } = req.body;
    const item = (db.data.atestados || []).find(a => a.id === atestado_id);
    if (!item) return res.status(404).json({ error: 'Atestado não encontrado.' });

    const { dataBR, hora } = getBrasiliaDateTime();
    item.status = aprovar ? 'Aprovado' : 'Recusado';
    item.respondido_por = gestor_nome || 'RH';
    item.respondido_em = `${dataBR} às ${hora.slice(0, 5)}`;
    db.save();

    criarENotificar({
        destinatario_id: item.colaborador_id,
        tipo: 'atestado',
        titulo: aprovar ? '✅ Atestado Médico Aprovado' : '❌ Atestado Médico Recusado',
        mensagem: `Seu atestado de ${formatDateBR(item.data_inicio)} (${item.dias} dia(s)) foi ${aprovar ? 'aprovado' : 'recusado'} por ${item.respondido_por}.`,
        meta: { atestado_id: item.id }
    });
    broadcastEvent('solicitacao_atualizada', { colaborador_id: item.colaborador_id }, 'all');

    res.json({ success: true, atestado: item });
});

// 12. RH - Anexar / Listar / Atualizar / Vincular / Excluir Holerite, Certificado ou Documento
app.post('/api/rh/anexar-documento', requireAdmin, async (req, res) => {
    const { tipo_doc, colaborador_id, titulo, competencia, carga_horaria, data_emissao, arquivo_nome, arquivo_base64 } = req.body;
    if (!colaborador_id) return res.status(400).json({ error: 'Selecione o colaborador destinatário do documento.' });
    const colab = db.data.colaboradores.find(c => c.id === colaborador_id);
    if (!colab) return res.status(404).json({ error: 'Colaborador não encontrado.' });

    const empresaNorm = jornadaEngine.normalizarEmpresa(colab.empresa);
    const dataHoje = getBrasiliaDateTime().dataBR;
    let storedName = null;
    let arquivoUrl = null;
    let nomeFinal = arquivo_nome || null;

    if (arquivo_base64) {
        try {
            const parsed = parseBase64Attachment(arquivo_base64, arquivo_nome || `${titulo || tipo_doc}.pdf`, tipo_doc || 'doc');
            if (parsed) {
                storedName = await db.saveAttachment(parsed.storedName, parsed.buffer);
                nomeFinal = parsed.cleanOrig;
                arquivoUrl = `/api/anexos/${storedName}`;
            }
        } catch (err) {
            console.error('[RH DOC] Erro ao salvar arquivo anexado:', err.message);
            return res.status(500).json({ error: 'Erro ao salvar o arquivo anexado.' });
        }
    }

    let criado = null;
    if (tipo_doc === 'holerite') {
        criado = {
            id: `hol_${Date.now()}_${Math.random().toString(36).slice(2, 5)}`,
            colaborador_id,
            empresa: empresaNorm,
            vinculo_pendente: false,
            competencia: competencia || 'Mês Atual',
            titulo: titulo || `Holerite ${competencia || ''}`.trim(),
            data_envio: dataHoje,
            data_disponibilizado: dataHoje,
            arquivo_nome: nomeFinal,
            arquivo_armazenado: storedName,
            arquivo_url: arquivoUrl,
            enviado_por: req.auth.nome,
            assinado: false
        };
        db.data.holerites.unshift(criado);
    } else if (tipo_doc === 'certificado') {
        criado = {
            id: `cert_${Date.now()}_${Math.random().toString(36).slice(2, 5)}`,
            colaborador_id,
            empresa: empresaNorm,
            vinculo_pendente: false,
            titulo: titulo || 'Certificado de Treinamento',
            carga_horaria: carga_horaria || '',
            data_emissao: data_emissao || dataHoje,
            data_disponibilizado: dataHoje,
            arquivo_nome: nomeFinal,
            arquivo_armazenado: storedName,
            arquivo_url: arquivoUrl,
            enviado_por: req.auth.nome
        };
        db.data.certificados.unshift(criado);
    } else if (tipo_doc === 'documento') {
        criado = {
            id: `doc_${Date.now()}_${Math.random().toString(36).slice(2, 5)}`,
            colaborador_id,
            empresa: empresaNorm,
            vinculo_pendente: false,
            titulo: titulo || 'Documento / Termo Assinado',
            data_assinatura: dataHoje,
            data_disponibilizado: dataHoje,
            arquivo_nome: nomeFinal,
            arquivo_armazenado: storedName,
            arquivo_url: arquivoUrl,
            enviado_por: req.auth.nome,
            status: 'Válido'
        };
        db.data.documentos_assinados.unshift(criado);
    } else {
        return res.status(400).json({ error: 'Tipo de documento inválido.' });
    }

    db.save();

    criarENotificar({
        destinatario_id: colab.id,
        tipo: 'documento',
        titulo: '📄 Novo Documento Disponível',
        mensagem: `O RH disponibilizou "${criado.titulo}" na sua área de documentos.`,
        meta: { tipo_doc, documento_id: criado.id }
    });

    res.json({ success: true, documento: anexarUrlAssinada(criado, req.auth), mensagem: 'Documento anexado com acesso exclusivo ao colaborador!' });
});

app.get('/api/rh/documentos', requireAdmin, (req, res) => {
    const { empresa, colaborador_id, tipo_doc, apenas_pendentes } = req.query;
    const colabMap = new Map((db.data.colaboradores || []).map(c => [c.id, c]));
    const mapItem = (tipo, item) => {
        const owner = item.colaborador_id ? colabMap.get(item.colaborador_id) : null;
        const emp = owner ? jornadaEngine.normalizarEmpresa(owner.empresa) : (item.empresa || 'Não vinculada');
        return anexarUrlAssinada({
            ...item,
            tipo_doc: tipo,
            colaborador_nome: owner ? owner.nome : '⚠️ Sem colaborador vinculado',
            empresa: emp,
            vinculo_pendente: !owner || Boolean(item.vinculo_pendente)
        }, req.auth);
    };
    let todos = [
        ...(db.data.holerites || []).map(i => mapItem('holerite', i)),
        ...(db.data.certificados || []).map(i => mapItem('certificado', i)),
        ...(db.data.documentos_assinados || []).map(i => mapItem('documento', i)),
        ...(db.data.folhas_ponto || []).map(i => mapItem('folha_ponto', i))
    ];
    if (empresa && empresa !== 'todas') {
        const empNorm = jornadaEngine.normalizarEmpresa(empresa);
        todos = todos.filter(d => jornadaEngine.normalizarEmpresa(d.empresa) === empNorm);
    }
    if (colaborador_id) {
        todos = todos.filter(d => d.colaborador_id === colaborador_id);
    }
    if (tipo_doc && tipo_doc !== 'todos') {
        todos = todos.filter(d => d.tipo_doc === tipo_doc);
    }
    if (apenas_pendentes === '1' || apenas_pendentes === 'true') {
        todos = todos.filter(d => d.vinculo_pendente);
    }
    res.json(todos);
});

app.post('/api/rh/documento/:tipo/:id/vincular', requireAdmin, (req, res) => {
    const { tipo, id } = req.params;
    const { colaborador_id } = req.body;
    if (!colaborador_id) return res.status(400).json({ error: 'Selecione o colaborador destinatário.' });
    const colab = db.data.colaboradores.find(c => c.id === colaborador_id);
    if (!colab) return res.status(404).json({ error: 'Colaborador não encontrado.' });

    const list = tipo === 'holerite' ? db.data.holerites
        : tipo === 'certificado' ? db.data.certificados
        : tipo === 'documento' ? db.data.documentos_assinados
        : tipo === 'folha_ponto' ? db.data.folhas_ponto : null;
    if (!list) return res.status(400).json({ error: 'Tipo de documento inválido.' });

    const item = list.find(d => d.id === id);
    if (!item) return res.status(404).json({ error: 'Documento não encontrado.' });

    item.colaborador_id = colab.id;
    item.empresa = jornadaEngine.normalizarEmpresa(colab.empresa);
    item.vinculo_pendente = false;
    if (tipo === 'folha_ponto') {
        item.colaborador_nome = colab.nome;
        item.colaborador_empresa = item.empresa;
    }
    db.save();
    return res.json({ success: true, documento: anexarUrlAssinada(item, req.auth), mensagem: `Documento vinculado exclusivamente a ${colab.nome}!` });
});

app.post('/api/rh/documento/:tipo/:id/arquivo', requireAdmin, async (req, res) => {
    const { tipo, id } = req.params;
    const { arquivo_nome, arquivo_base64 } = req.body;
    if (!arquivo_base64) return res.status(400).json({ error: 'Selecione um arquivo para enviar.' });

    const list = tipo === 'holerite' ? db.data.holerites
        : tipo === 'certificado' ? db.data.certificados
        : tipo === 'documento' ? db.data.documentos_assinados : null;
    if (!list) return res.status(400).json({ error: 'Tipo inválido.' });

    const item = list.find(d => d.id === id);
    if (!item) return res.status(404).json({ error: 'Documento não encontrado.' });

    try {
        const parsed = parseBase64Attachment(arquivo_base64, arquivo_nome || `${item.titulo || tipo}.pdf`, tipo);
        if (!parsed) return res.status(400).json({ error: 'Arquivo inválido.' });
        if (item.arquivo_armazenado) {
            db.deleteAttachment(item.arquivo_armazenado).catch(() => {});
        }
        const storedName = await db.saveAttachment(parsed.storedName, parsed.buffer);
        item.arquivo_nome = parsed.cleanOrig;
        item.arquivo_armazenado = storedName;
        item.arquivo_url = `/api/anexos/${storedName}`;
        db.save();
        return res.json({ success: true, documento: anexarUrlAssinada(item, req.auth), mensagem: 'Arquivo atualizado com sucesso!' });
    } catch (e) {
        return res.status(500).json({ error: 'Erro ao salvar arquivo.' });
    }
});

app.delete('/api/rh/documento/:tipo/:id', requireAdmin, async (req, res) => {
    const { tipo, id } = req.params;
    const list = tipo === 'holerite' ? db.data.holerites
        : tipo === 'certificado' ? db.data.certificados
        : tipo === 'documento' ? db.data.documentos_assinados : null;
    if (!list) return res.status(400).json({ error: 'Tipo inválido.' });

    const idx = list.findIndex(d => d.id === id);
    if (idx === -1) return res.status(404).json({ error: 'Documento não encontrado.' });

    const [removed] = list.splice(idx, 1);
    if (removed && removed.arquivo_armazenado) {
        db.deleteAttachment(removed.arquivo_armazenado).catch(() => {});
    }
    db.save();
    return res.json({ success: true, mensagem: 'Documento removido com sucesso!' });
});

// ========================================================
// 13. MÓDULO FOLHAS DE PONTO (PRIVADO / LGPD)
// ========================================================
app.get('/api/folhas-ponto', requireAuth, (req, res) => {
    const { colaborador_id, mes, ano, empresa } = req.query;
    if (!db.data.folhas_ponto) db.data.folhas_ponto = [];

    if (req.auth.perfil !== 'admin' && colaborador_id && colaborador_id !== req.auth.id) {
        return res.status(403).json({ error: 'Acesso negado: você só pode consultar suas próprias folhas de ponto.' });
    }

    let list = db.data.folhas_ponto;
    if (req.auth.perfil !== 'admin') {
        list = list.filter(f => f.colaborador_id === req.auth.id && !f.vinculo_pendente);
    } else {
        if (colaborador_id) {
            list = list.filter(f => f.colaborador_id === colaborador_id);
        }
        if (empresa && empresa !== 'todas') {
            const empNorm = jornadaEngine.normalizarEmpresa(empresa);
            list = list.filter(f => jornadaEngine.normalizarEmpresa(f.colaborador_empresa || f.empresa) === empNorm);
        }
    }
    if (mes) {
        list = list.filter(f => String(f.mes) === String(mes));
    }
    if (ano) {
        list = list.filter(f => String(f.ano) === String(ano));
    }
    res.json(list.map(f => anexarUrlAssinada(f, req.auth)));
});

app.post('/api/rh/anexar-folha-ponto', requireAdmin, async (req, res) => {
    const { colaborador_id, mes, ano, tipo, titulo, arquivo_nome, arquivo_base64, enviado_por } = req.body;
    if (!colaborador_id) return res.status(400).json({ error: 'Colaborador não informado.' });
    if (!arquivo_base64 && !arquivo_nome) return res.status(400).json({ error: 'Arquivo obrigatório.' });

    const colab = db.data.colaboradores.find(c => c.id === colaborador_id);
    if (!colab) return res.status(404).json({ error: 'Colaborador não encontrado.' });

    if (!db.data.folhas_ponto) db.data.folhas_ponto = [];

    const m = parseInt(mes) || (new Date().getMonth() + 1);
    const y = parseInt(ano) || new Date().getFullYear();
    const compStr = `${String(m).padStart(2, '0')}/${y}`;
    const empresaNorm = jornadaEngine.normalizarEmpresa(colab.empresa);

    let filename = arquivo_nome || `Folha_Ponto_${colab.nome.replace(/\s+/g, '_')}_${m}_${y}.pdf`;
    filename = filename.replace(/[^a-zA-Z0-9._-]/g, '_');

    let arquivoUrl = null;
    let storedName = null;

    if (arquivo_base64) {
        const parsed = parseBase64Attachment(arquivo_base64, filename, 'folha');
        if (parsed) {
            // Armazenamento privado (nunca grava em public/folhas_pdf)
            storedName = await db.saveAttachment(parsed.storedName, parsed.buffer);
            arquivoUrl = `/api/anexos/${storedName}`;
        }
    }

    const novaFolha = {
        id: `folha_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`,
        colaborador_id: colab.id,
        colaborador_nome: colab.nome,
        colaborador_empresa: empresaNorm,
        empresa: empresaNorm,
        vinculo_pendente: false,
        mes: m,
        ano: y,
        competencia: compStr,
        tipo: tipo || 'Folha de Ponto Oficial',
        titulo: titulo || `Folha de Ponto - ${compStr}`,
        arquivo_nome: filename,
        arquivo_armazenado: storedName,
        arquivo_url: arquivoUrl,
        enviado_em: getBrasiliaDateTime().dataBR + ' ' + getBrasiliaDateTime().hora,
        enviado_por: enviado_por || req.auth.nome || 'Gestão RH'
    };

    db.data.folhas_ponto = db.data.folhas_ponto.filter(f => !(f.colaborador_id === colab.id && f.competencia === compStr && f.arquivo_nome === filename));
    db.data.folhas_ponto.unshift(novaFolha);
    db.save();

    res.json({ success: true, folha: anexarUrlAssinada(novaFolha, req.auth), mensagem: 'Folha de ponto anexada com privacidade exclusiva ao colaborador!' });
});

app.delete('/api/rh/folha-ponto/:id', requireAdmin, (req, res) => {
    const { id } = req.params;
    if (!db.data.folhas_ponto) db.data.folhas_ponto = [];
    const idx = db.data.folhas_ponto.findIndex(f => f.id === id);
    if (idx === -1) return res.status(404).json({ error: 'Folha não encontrada.' });

    const removida = db.data.folhas_ponto.splice(idx, 1)[0];
    if (removida && removida.arquivo_armazenado) {
        db.deleteAttachment(removida.arquivo_armazenado).catch(() => {});
    }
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
    const { dataISO } = getBrasiliaDateTime();
    res.json(db.data.colaboradores.map(({ senha, ...c }) => {
        const feriasInfo = verificarFeriasAtivas(c, dataISO);
        return {
            ...c,
            sem_almoco: isSemAlmoco(c),
            em_ferias_hoje: feriasInfo.emFerias,
            ferias_info: feriasInfo
        };
    }));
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

            const { dataBR: hojeBR, hora: horaAgora } = getBrasiliaDateTime();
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
                ajustado_por: gestor_nome || 'Gabriel (Admin)',
                ajustado_em: `${hojeBR} às ${horaAgora.slice(0, 5)}`
            };
            ponto.hash_comprovante = db.generateHash(ponto);
            db.data.pontos.push(ponto);
        }
    });

    db.save();
    criarENotificar({
        destinatario_id: colab.id,
        tipo: 'ajuste',
        titulo: '✏️ Ponto Ajustado pelo RH',
        mensagem: `Seus horários do dia ${formatDateBR(data)} foram ajustados por ${gestor_nome || 'RH'}. Motivo: ${motivo || 'Ajuste autorizado pelo RH'}`,
        meta: { data }
    });
    broadcastEvent('ponto_atualizado', { colaborador_id: colab.id, data }, 'all');

    res.json({ success: true, mensagem: 'Ponto ajustado com sucesso pelo Administrador!' });
});

// 3. Salvar/Modificar Tudo do Colaborador (Criar ou Editar Cadastro Completo + Férias + Desativação)
app.post('/api/gestao/colaborador/salvar', (req, res) => {
    const {
        id, matricula, nome, cpf, telefone, email, cargo, setor, empresa,
        data_admissao, data_nascimento, carga_horaria, perfil, nova_senha,
        ativo, em_ferias, ferias_inicio, ferias_fim, motivo_desligamento,
        dispensado_ponto, sem_almoco
    } = req.body;

    if (!nome || !cpf) {
        return res.status(400).json({ error: 'Nome e CPF são obrigatórios.' });
    }

    let colab = null;
    let foiDesativado = false;
    if (id) {
        colab = db.data.colaboradores.find(c => c.id === id);
    }

    if (colab) {
        const estavaAtivo = colab.ativo !== false;
        colab.nome = nome.trim();
        colab.cpf = cpf.trim();
        if (matricula !== undefined) colab.matricula = matricula.trim();
        if (telefone !== undefined) colab.telefone = telefone.trim();
        if (email !== undefined) colab.email = email.trim();
        if (cargo) colab.cargo = cargo.trim();
        if (setor) colab.setor = setor.trim();
        if (empresa) colab.empresa = empresa.trim();
        if (data_admissao) colab.data_admissao = data_admissao;
        if (data_nascimento) colab.data_nascimento = data_nascimento;
        if (carga_horaria) colab.carga_horaria = Number(carga_horaria);
        if (perfil) colab.perfil = perfil;
        if (typeof ativo === 'boolean') {
            if (colab.id === 'colab_1' && !ativo) {
                return res.status(400).json({ error: 'Não é possível desativar o Administrador Master.' });
            }
            colab.ativo = ativo;
            if (estavaAtivo && !ativo) {
                foiDesativado = true;
                colab.desligado_em = getBrasiliaDateTime().dataBR;
                colab.motivo_desligamento = motivo_desligamento || 'Desligado pelo RH';
            } else if (!estavaAtivo && ativo) {
                colab.desligado_em = null;
                colab.motivo_desligamento = null;
            }
        }
        if (typeof em_ferias === 'boolean') {
            colab.em_ferias = em_ferias;
            colab.ferias_inicio = em_ferias ? (ferias_inicio || null) : null;
            colab.ferias_fim = em_ferias ? (ferias_fim || null) : null;
        }
        if (typeof dispensado_ponto === 'boolean') {
            colab.dispensado_ponto = dispensado_ponto;
        }
        if (typeof sem_almoco === 'boolean') {
            colab.sem_almoco = sem_almoco;
        }
        if (nova_senha && nova_senha.trim().length >= 4) {
            colab.senha = nova_senha.trim();
            colab.primeiro_acesso = false;
        }
    } else {
        const novoId = 'colab_' + Date.now();
        const cleanCpf = cpf.replace(/\D/g, '');
        const novoColab = {
            id: novoId,
            matricula: matricula || String(db.data.colaboradores.length + 1).padStart(4, '0'),
            nome: nome.trim(),
            cpf: cpf.trim(),
            telefone: telefone ? telefone.trim() : '',
            email: email ? email.trim() : '',
            cargo: cargo ? cargo.trim() : 'Colaborador',
            setor: setor ? setor.trim() : 'Operacional',
            empresa: empresa ? empresa.trim() : 'B2 Energia Solar',
            data_admissao: data_admissao || getBrasiliaDateTime().dataISO,
            data_nascimento: data_nascimento || '1995-01-01',
            carga_horaria: Number(carga_horaria) || 42,
            perfil: perfil || 'colaborador',
            senha: nova_senha && nova_senha.trim() ? nova_senha.trim() : cleanCpf,
            ativo: true,
            em_ferias: Boolean(em_ferias),
            ferias_inicio: em_ferias ? (ferias_inicio || null) : null,
            ferias_fim: em_ferias ? (ferias_fim || null) : null,
            dispensado_ponto: Boolean(dispensado_ponto),
            sem_almoco: typeof sem_almoco === 'boolean' ? sem_almoco : /estagi[aá]ri/i.test(cargo || ''),
            primeiro_acesso: true
        };
        db.data.colaboradores.push(novoColab);
        colab = novoColab;
    }

    // Se o RH preencheu todos os dados principais (nome, CPF, telefone, email e nascimento),
    // marca automaticamente como Cadastro Confirmado!
    const cadastroCompleto = Boolean(
        colab.nome && colab.nome.trim() &&
        colab.cpf && colab.cpf.trim() &&
        colab.telefone && colab.telefone.trim() &&
        colab.email && colab.email.trim() &&
        colab.data_nascimento && colab.data_nascimento.trim()
    );
    if (cadastroCompleto) {
        colab.dados_atualizados = true;
        if (!colab.atualizado_em) {
            colab.atualizado_em = getBrasiliaDateTime().dataBR;
        }
        colab.confirmado_por_rh = true;
    }

    db.save();
    if (foiDesativado) {
        broadcastEvent('usuario_desativado', { colaborador_id: colab.id, motivo: colab.motivo_desligamento }, colab.id);
    }
    broadcastEvent('colaborador_atualizado', { colaborador_id: colab.id }, 'all');

    const { senha: _, ...safeColab } = colab;
    res.json({ success: true, colaborador: safeColab, mensagem: 'Dados do colaborador salvos com sucesso!' });
});

// 3.1 Desativar (Desligar) ou Reativar Usuário rapidamente mantendo histórico CLT
app.post('/api/gestao/colaborador/status', (req, res) => {
    const { colaborador_id, ativo, motivo_desligamento } = req.body;
    const colab = db.data.colaboradores.find(c => c.id === colaborador_id);
    if (!colab) return res.status(404).json({ error: 'Colaborador não encontrado.' });

    if (colaborador_id === 'colab_1' && !ativo) {
        return res.status(400).json({ error: 'Não é possível desativar o Administrador Master.' });
    }

    colab.ativo = Boolean(ativo);
    if (!colab.ativo) {
        colab.desligado_em = getBrasiliaDateTime().dataBR;
        colab.motivo_desligamento = motivo_desligamento || 'Desligamento / Inativado pelo RH';
        // Remove assinaturas push de usuário desligado
        if (db.data.push_subscriptions) {
            db.data.push_subscriptions = db.data.push_subscriptions.filter(s => s.colaborador_id !== colaborador_id);
        }
    } else {
        colab.desligado_em = null;
        colab.motivo_desligamento = null;
    }

    db.save();

    if (!colab.ativo) {
        broadcastEvent('usuario_desativado', { colaborador_id: colab.id, motivo: colab.motivo_desligamento }, colab.id);
    }
    broadcastEvent('colaborador_atualizado', { colaborador_id: colab.id, ativo: colab.ativo }, 'all');

    res.json({
        success: true,
        ativo: colab.ativo,
        mensagem: colab.ativo
            ? `✅ ${colab.nome} foi reativado com sucesso.`
            : `⛔ ${colab.nome} foi desativado (desligado). O acesso ao ponto foi bloqueado e o histórico preservado.`
    });
});

// 3.2 Ativar ou Encerrar Férias do Colaborador (Bloqueia batida de ponto durante férias)
app.post('/api/gestao/colaborador/ferias-status', (req, res) => {
    const { colaborador_id, em_ferias, ferias_inicio, ferias_fim } = req.body;
    const colab = db.data.colaboradores.find(c => c.id === colaborador_id);
    if (!colab) return res.status(404).json({ error: 'Colaborador não encontrado.' });

    colab.em_ferias = Boolean(em_ferias);
    if (colab.em_ferias) {
        colab.ferias_inicio = ferias_inicio || getBrasiliaDateTime().dataISO;
        colab.ferias_fim = ferias_fim || addDaysISO(colab.ferias_inicio, 29);
    } else {
        colab.ferias_inicio = null;
        colab.ferias_fim = null;
    }

    db.save();

    criarENotificar({
        destinatario_id: colab.id,
        tipo: 'ferias',
        titulo: colab.em_ferias ? '🏖️ Período de Férias Ativado' : '✅ Férias Encerradas — Ponto Liberado',
        mensagem: colab.em_ferias
            ? `Suas férias foram ativadas pelo RH (${formatDateBR(colab.ferias_inicio)} a ${formatDateBR(colab.ferias_fim)}). O registro de ponto fica bloqueado nesse período.`
            : 'Seu período de férias foi encerrado pelo RH. O registro de ponto obrigatório foi liberado novamente.',
        meta: { em_ferias: colab.em_ferias, ferias_inicio: colab.ferias_inicio, ferias_fim: colab.ferias_fim }
    });
    broadcastEvent('colaborador_atualizado', { colaborador_id: colab.id, em_ferias: colab.em_ferias }, 'all');

    res.json({
        success: true,
        em_ferias: colab.em_ferias,
        ferias_inicio: colab.ferias_inicio,
        ferias_fim: colab.ferias_fim,
        mensagem: colab.em_ferias
            ? `🏖️ ${colab.nome} colocado em FÉRIAS (${formatDateBR(colab.ferias_inicio)} a ${formatDateBR(colab.ferias_fim)}). Ponto bloqueado automaticamente.`
            : `✅ Férias encerradas para ${colab.nome}. Ponto liberado.`
    });
});

// 3.3 Dispensar ou Tornar Obrigatório o Registro de Ponto do Colaborador
app.post('/api/gestao/colaborador/dispensa-ponto', (req, res) => {
    const { colaborador_id, dispensado_ponto } = req.body;
    const colab = db.data.colaboradores.find(c => c.id === colaborador_id);
    if (!colab) return res.status(404).json({ error: 'Colaborador não encontrado.' });

    colab.dispensado_ponto = Boolean(dispensado_ponto);
    db.save();

    broadcastEvent('colaborador_atualizado', { colaborador_id: colab.id, dispensado_ponto: colab.dispensado_ponto }, 'all');

    res.json({
        success: true,
        dispensado_ponto: colab.dispensado_ponto,
        mensagem: colab.dispensado_ponto
            ? `🚫 ${colab.nome} foi dispensado de bater ponto (sem cobranças automáticas).`
            : `✅ Registro de ponto obrigatório reativado para ${colab.nome}.`
    });
});

// 4. Excluir Colaborador
app.post('/api/gestao/colaborador/excluir', (req, res) => {
    const { colaborador_id } = req.body;
    const index = db.data.colaboradores.findIndex(c => c.id === colaborador_id);
    if (index === -1) return res.status(404).json({ error: 'Colaborador não encontrado.' });

    if (colaborador_id === 'colab_1') {
        return res.status(400).json({ error: 'Não é possível excluir o Administrador Master.' });
    }

    db.data.colaboradores.splice(index, 1);
    db.save();
    broadcastEvent('usuario_desativado', { colaborador_id }, colaborador_id);
    broadcastEvent('colaborador_atualizado', { colaborador_id }, 'all');
    res.json({ success: true, mensagem: 'Colaborador removido com sucesso!' });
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

// 4.7 Folha de Ponto Mensal Oficial (Espelho de Ponto CLT / PDF) — Motor de Escalas & Recesso
app.get('/api/gestao/folha-ponto-mensal', (req, res) => {
    const { colaborador_id, ano, mes } = req.query;
    if (!colaborador_id) return res.status(400).json({ error: 'Colaborador não informado.' });

    const colab = db.data.colaboradores.find(c => c.id === colaborador_id);
    if (!colab) return res.status(404).json({ error: 'Colaborador não encontrado.' });

    const y = parseInt(ano) || 2026;
    const m = parseInt(mes) || 12;

    const totalDias = new Date(y, m, 0).getDate();
    const diasMes = [];
    const escalasUsadas = new Map();

    let totalMinutosMes = 0;
    let totalMinutosPrevistos = 0;
    let diasTrabalhados = 0;
    let totalMinutosExtras = 0;
    let totalMinutosAtrasos = 0;
    let totalMinutosSaidaAntecipada = 0;
    let totalMinutosDebito = 0;
    let diasRecesso = 0;

    for (let d = 1; d <= totalDias; d++) {
        const diaStr = String(d).padStart(2, '0');
        const mesStr = String(m).padStart(2, '0');
        const dataISO = `${y}-${mesStr}-${diaStr}`;
        const dataBR = `${diaStr}/${mesStr}/${y}`;

        const pontosDia = (db.data.pontos || [])
            .filter(p => p.colaborador_id === colaborador_id && p.data === dataISO)
            .sort((a, b) => a.horario.localeCompare(b.horario));

        const feriasInfo = verificarFeriasAtivas(colab, dataISO);
        const calc = jornadaEngine.calcularDiaCompleto(db.data, colab, dataISO, pontosDia, feriasInfo);

        if (calc.escalaId && !escalasUsadas.has(calc.escalaId)) {
            escalasUsadas.set(calc.escalaId, { id: calc.escalaId, nome: calc.escalaNome, cargaSemanal: calc.escalaCargaSemanal });
        }

        if (calc.recesso) diasRecesso++;
        if (calc.minutosTrabalhados > 0) {
            diasTrabalhados++;
            totalMinutosMes += calc.minutosTrabalhados;
        }
        totalMinutosPrevistos += calc.metaPrevista;
        totalMinutosExtras += (calc.extra50Min + calc.extra100Min);
        totalMinutosAtrasos += calc.atrasoMin;
        totalMinutosSaidaAntecipada += calc.saidaAntecipadaMin;
        totalMinutosDebito += calc.debitoMin;

        diasMes.push({
            dia: d,
            dataISO,
            dataBR,
            diaSemana: calc.diaSemana,
            isFimDeSemana: (calc.isDescansoSemanal || calc.isFeriado),
            entrada: calc.entrada,
            saidaAlmoco: calc.saidaAlmoco,
            retornoAlmoco: calc.retornoAlmoco,
            saidaFinal: calc.saidaFinal,
            totalHoras: jornadaEngine.formatMinHHMM(calc.minutosTrabalhados),
            metaDia: jornadaEngine.formatMinHHMM(calc.metaPrevista),
            escalaNome: calc.escalaNome,
            atrasoMin: calc.atrasoMin,
            saidaAntecipadaMin: calc.saidaAntecipadaMin,
            tag: calc.tag,
            obs: calc.situacao
        });
    }

    const saldoGeralMin = totalMinutosExtras - totalMinutosDebito;
    const mesesNomes = ['Janeiro', 'Fevereiro', 'Março', 'Abril', 'Maio', 'Junho', 'Julho', 'Agosto', 'Setembro', 'Outubro', 'Novembro', 'Dezembro'];

    res.json({
        empresa: {
            nome: jornadaEngine.normalizarEmpresa(colab.empresa),
            razaoSocial: 'B2 ENERGIA SOLAR & LB BLOCOS LTDA',
            cnpj: '45.123.890/0001-99',
            endereco: 'Vitória / Serra - ES'
        },
        colaborador: {
            id: colab.id,
            nome: colab.nome,
            cpf: colab.cpf,
            cargo: colab.cargo,
            empresa: jornadaEngine.normalizarEmpresa(colab.empresa),
            dataAdmissao: colab.data_admissao || colab.dataAdmissao || '01/01/2026'
        },
        periodo: {
            mes: m,
            ano: y,
            mesExtenso: mesesNomes[m - 1]
        },
        escalasVigentesNoMes: Array.from(escalasUsadas.values()),
        totais: {
            diasTrabalhados,
            diasRecesso,
            totalHorasTrabalhadas: jornadaEngine.formatMinHoras(totalMinutosMes),
            totalHorasPrevistas: jornadaEngine.formatMinHoras(totalMinutosPrevistos),
            totalHorasExtras: jornadaEngine.formatMinHoras(totalMinutosExtras),
            totalAtrasos: jornadaEngine.formatMinHoras(totalMinutosAtrasos),
            totalSaidasAntecipadas: jornadaEngine.formatMinHoras(totalMinutosSaidaAntecipada),
            saldoBancoHoras: jornadaEngine.formatSaldoMin(saldoGeralMin)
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
    const m = parseInt(mes) || 12;
    const totalDias = new Date(y, m, 0).getDate();

    let totalMinutosTrabalhados = 0;
    let totalMinutosPrevistos = 0;
    let totalMinutosExtras50 = 0;
    let totalMinutosExtras100 = 0;
    let totalMinutosDebito = 0;
    let totalMinutosAtrasos = 0;
    let totalMinutosSaidasAntecipadas = 0;
    let diasTrabalhados = 0;
    let diasRecesso = 0;
    const escalasUsadas = new Map();

    const dias = [];

    for (let d = 1; d <= totalDias; d++) {
        const dStr = String(d).padStart(2, '0');
        const mStr = String(m).padStart(2, '0');
        const dataISO = `${y}-${mStr}-${dStr}`;
        const dataBR = `${dStr}/${mStr}/${y}`;

        const pontosDia = (db.data.pontos || []).filter(p => p.colaborador_id === id && p.data === dataISO);
        const feriasInfo = verificarFeriasAtivas(colab, dataISO);
        const calc = jornadaEngine.calcularDiaCompleto(db.data, colab, dataISO, pontosDia, feriasInfo);

        if (calc.escalaId && !escalasUsadas.has(calc.escalaId)) {
            escalasUsadas.set(calc.escalaId, {
                id: calc.escalaId,
                nome: calc.escalaNome,
                cargaSemanal: calc.escalaCargaSemanal,
                origem: calc.origemEscala
            });
        }

        const ptsAjustados = pontosDia.filter(p => p.editado_manual);
        const teveAjuste = ptsAjustados.length > 0;
        const motivoAjuste = teveAjuste ? (ptsAjustados[0].motivo_manual || 'Ajuste autorizado pelo RH') : '';
        const ajustadoPor = teveAjuste ? (ptsAjustados[0].ajustado_por || 'RH') : '';
        const ajustadoEm = teveAjuste ? (ptsAjustados[0].ajustado_em || '') : '';

        if (calc.recesso) diasRecesso++;
        if (calc.minutosTrabalhados > 0) {
            diasTrabalhados++;
            totalMinutosTrabalhados += calc.minutosTrabalhados;
        }
        totalMinutosPrevistos += calc.metaPrevista;
        totalMinutosExtras50 += calc.extra50Min;
        totalMinutosExtras100 += calc.extra100Min;
        totalMinutosDebito += calc.debitoMin;
        totalMinutosAtrasos += calc.atrasoMin;
        totalMinutosSaidasAntecipadas += calc.saidaAntecipadaMin;

        dias.push({
            dia: d,
            dataISO,
            dataBR,
            diaSemana: calc.diaSemana,
            isDiaUtil: calc.isDiaUtil,
            isFimDeSemana: (calc.isDescansoSemanal || calc.isFeriado),
            escalaId: calc.escalaId,
            escalaNome: calc.escalaNome,
            escalaCargaSemanal: calc.escalaCargaSemanal,
            horarioPrevisto: calc.horarioPrevisto,
            entrada: calc.entrada,
            saidaAlmoco: calc.saidaAlmoco,
            retornoAlmoco: calc.retornoAlmoco,
            saidaFinal: calc.saidaFinal,
            minutosTrabalhados: calc.minutosTrabalhados,
            horasTrabalhadasFormatada: calc.minutosTrabalhados > 0 ? jornadaEngine.formatMinHoras(calc.minutosTrabalhados) : '--:--',
            metaPrevistaMin: calc.metaPrevista,
            metaPrevistaFormatada: calc.metaPrevista > 0 ? jornadaEngine.formatMinHoras(calc.metaPrevista) : '--:--',
            saldoMin: calc.saldoMin,
            saldoFormatado: jornadaEngine.formatSaldoMin(calc.saldoMin),
            extra50Min: calc.extra50Min,
            extra100Min: calc.extra100Min,
            debitoMin: calc.debitoMin,
            atrasoMin: calc.atrasoMin,
            saidaAntecipadaMin: calc.saidaAntecipadaMin,
            falta: calc.falta,
            tag: calc.tag,
            recesso: calc.recesso,
            situacao: calc.situacao,
            teveAjuste,
            motivoAjuste,
            ajustadoPor,
            ajustadoEm
        });
    }

    const saldoGeralMin = (totalMinutosExtras50 + totalMinutosExtras100) - totalMinutosDebito;
    const mesesNomes = ['Janeiro', 'Fevereiro', 'Março', 'Abril', 'Maio', 'Junho', 'Julho', 'Agosto', 'Setembro', 'Outubro', 'Novembro', 'Dezembro'];

    res.json({
        colaborador: {
            id: colab.id,
            nome: colab.nome,
            cpf: colab.cpf,
            cargo: colab.cargo,
            empresa: jornadaEngine.normalizarEmpresa(colab.empresa)
        },
        periodo: {
            mes: m,
            ano: y,
            mesExtenso: mesesNomes[m - 1],
            competencia: `${String(m).padStart(2, '0')}/${y}`
        },
        escalasVigentesNoMes: Array.from(escalasUsadas.values()),
        totais: {
            diasTrabalhados,
            diasRecesso,
            totalTrabalhadoMinutos: totalMinutosTrabalhados,
            totalTrabalhadoFormatado: jornadaEngine.formatMinHoras(totalMinutosTrabalhados),
            totalPrevistoMinutos: totalMinutosPrevistos,
            totalPrevistoFormatado: jornadaEngine.formatMinHoras(totalMinutosPrevistos),
            totalExtras50Minutos: totalMinutosExtras50,
            totalExtras50Formatado: jornadaEngine.formatSaldoMin(totalMinutosExtras50),
            totalExtras100Minutos: totalMinutosExtras100,
            totalExtras100Formatado: jornadaEngine.formatSaldoMin(totalMinutosExtras100),
            totalExtrasGeralMinutos: (totalMinutosExtras50 + totalMinutosExtras100),
            totalExtrasGeralFormatado: jornadaEngine.formatSaldoMin(totalMinutosExtras50 + totalMinutosExtras100),
            totalDebitoMinutos: totalMinutosDebito,
            totalDebitoFormatado: jornadaEngine.formatSaldoMin(-totalMinutosDebito),
            totalAtrasosMinutos: totalMinutosAtrasos,
            totalAtrasosFormatado: jornadaEngine.formatMinHoras(totalMinutosAtrasos),
            totalSaidasAntecipadasMinutos: totalMinutosSaidasAntecipadas,
            totalSaidasAntecipadasFormatado: jornadaEngine.formatMinHoras(totalMinutosSaidasAntecipadas),
            saldoBancoHorasMinutos: saldoGeralMin,
            saldoBancoHorasFormatado: jornadaEngine.formatSaldoMin(saldoGeralMin),
            saldoStatus: saldoGeralMin > 0 ? 'positivo' : (saldoGeralMin < 0 ? 'negativo' : 'zerado')
        },
        dias
    });
});

// ========================================================
// 14B. GESTÃO DE ESCALAS E JORNADAS (ADMIN + CONSULTA COLAB)
// ========================================================
function registrarHistoricoEscala({ admin, acao, escala_anterior, nova_escala, vigencia_inicio, colaboradores_afetados }) {
    if (!Array.isArray(db.data.historico_escalas)) db.data.historico_escalas = [];
    const { dataBR, hora, timestamp } = getBrasiliaDateTime();
    db.data.historico_escalas.unshift({
        id: `hist_esc_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
        admin_id: admin?.id || 'admin',
        admin_nome: admin?.nome || 'Administrador',
        data_hora: `${dataBR} às ${hora.slice(0, 5)}`,
        data_hora_iso: timestamp,
        acao,
        escala_anterior: escala_anterior || null,
        nova_escala: nova_escala || null,
        vigencia_inicio: vigencia_inicio || null,
        colaboradores_afetados: colaboradores_afetados || []
    });
    if (db.data.historico_escalas.length > 500) {
        db.data.historico_escalas = db.data.historico_escalas.slice(0, 500);
    }
}

app.get('/api/escalas', requireAuth, (req, res) => {
    const { dataISO } = getBrasiliaDateTime();
    const { empresa, incluir_inativas } = req.query;
    let escalas = (db.data.escalas || []).map(e => {
        const calc = jornadaEngine.calcularCargaEscala(e.dias_semana);
        const div = jornadaEngine.verificarDivergenciaCarga(e.carga_horaria_semanal, e.dias_semana);
        let statusVigencia = 'vigente';
        if (e.ativa === false) statusVigencia = 'inativa';
        else if (e.vigencia_inicio && dataISO < e.vigencia_inicio) statusVigencia = 'futura';
        else if (e.vigencia_fim && dataISO > e.vigencia_fim) statusVigencia = 'encerrada';
        return {
            ...e,
            carga_calculada_horas: calc.horasSemanais,
            dias_detalhes: calc.diasDetalhes,
            divergencia: div,
            status_vigencia: statusVigencia
        };
    });
    if (incluir_inativas !== '1' && incluir_inativas !== 'true') {
        escalas = escalas.filter(e => e.ativa !== false);
    }
    if (empresa && empresa !== 'todas') {
        const empNorm = jornadaEngine.normalizarEmpresa(empresa);
        escalas = escalas.filter(e => e.escopo === 'geral' || jornadaEngine.normalizarEmpresa(e.empresa) === empNorm);
    }
    const colabMap = new Map((db.data.colaboradores || []).map(c => [c.id, c]));
    const escalaMap = new Map((db.data.escalas || []).map(e => [e.id, e]));
    const atribuicoes = (db.data.atribuicoes_escalas || []).map(a => {
        const c = a.colaborador_id ? colabMap.get(a.colaborador_id) : null;
        const e = escalaMap.get(a.escala_id);
        let statusVigencia = 'vigente';
        if (a.ativa === false) statusVigencia = 'inativa';
        else if (a.vigencia_inicio && dataISO < a.vigencia_inicio) statusVigencia = 'futura';
        else if (a.vigencia_fim && dataISO > a.vigencia_fim) statusVigencia = 'encerrada';
        return {
            ...a,
            colaborador_nome: c ? c.nome : null,
            colaborador_empresa: c ? jornadaEngine.normalizarEmpresa(c.empresa) : (a.empresa || null),
            escala_nome: e ? e.nome : a.escala_id,
            status_vigencia: statusVigencia
        };
    });
    res.json({ dataAtual: dataISO, escalas, atribuicoes });
});

app.get('/api/colaborador/:id/minha-escala', requireAuth, (req, res) => {
    const { id } = req.params;
    if (req.auth.perfil !== 'admin' && req.auth.id !== id) {
        return res.status(403).json({ error: 'Acesso negado: você só pode consultar sua própria escala.' });
    }
    const colab = db.data.colaboradores.find(c => c.id === id);
    if (!colab) return res.status(404).json({ error: 'Colaborador não encontrado.' });

    const { dataISO } = getBrasiliaDateTime();
    const atual = jornadaEngine.resolverEscalaColaborador(db.data, colab, dataISO);
    const empNorm = jornadaEngine.normalizarEmpresa(colab.empresa);

    // Próxima alteração futura programada (individual ou empresa)
    const futurasAtrib = (db.data.atribuicoes_escalas || [])
        .filter(a => a.ativa !== false && a.vigencia_inicio && a.vigencia_inicio > dataISO && (
            (a.tipo === 'colaborador' && a.colaborador_id === colab.id) ||
            (a.tipo === 'empresa' && jornadaEngine.normalizarEmpresa(a.empresa) === empNorm)
        ))
        .map(a => {
            const esc = (db.data.escalas || []).find(e => e.id === a.escala_id && e.ativa !== false);
            return esc ? { vigencia_inicio: a.vigencia_inicio, origem: a.tipo, escala: esc } : null;
        })
        .filter(Boolean);

    const futurasEscalas = (db.data.escalas || [])
        .filter(e => e.ativa !== false && e.escopo === 'empresa' && jornadaEngine.normalizarEmpresa(e.empresa) === empNorm && e.vigencia_inicio && e.vigencia_inicio > dataISO)
        .map(e => ({ vigencia_inicio: e.vigencia_inicio, origem: 'empresa', escala: e }));

    const todasFuturas = [...futurasAtrib, ...futurasEscalas]
        .sort((a, b) => a.vigencia_inicio.localeCompare(b.vigencia_inicio));

    res.json({
        dataAtual: dataISO,
        colaborador: { id: colab.id, nome: colab.nome, empresa: empNorm },
        escalaAtual: {
            ...atual.escala,
            origem: atual.origem,
            vigencia_inicio: atual.vigencia_inicio,
            carga_calculada: jornadaEngine.calcularCargaEscala(atual.escala.dias_semana)
        },
        proximasAlteracoes: todasFuturas.slice(0, 5)
    });
});

app.post('/api/escalas', requireAdmin, (req, res) => {
    const {
        nome, descricao, escopo, empresa, escala_tipo,
        vigencia_inicio, vigencia_fim, carga_horaria_semanal,
        dias_semana, confirmar_divergencia
    } = req.body;

    if (!nome || !nome.trim()) return res.status(400).json({ error: 'Informe o nome da escala.' });
    if (!vigencia_inicio) return res.status(400).json({ error: 'Informe a data de início da vigência.' });
    if (!dias_semana || typeof dias_semana !== 'object') return res.status(400).json({ error: 'Configure os horários dos dias da semana.' });

    const calc = jornadaEngine.calcularCargaEscala(dias_semana);
    const cargaFinal = Number(carga_horaria_semanal) > 0 ? Number(carga_horaria_semanal) : calc.horasSemanais;
    const div = jornadaEngine.verificarDivergenciaCarga(cargaFinal, dias_semana);

    if (div.divergente && !confirmar_divergencia) {
        return res.status(409).json({
            requer_confirmacao: true,
            divergencia: div,
            error: div.mensagem
        });
    }

    const { dataBR, hora } = getBrasiliaDateTime();
    const novaEscala = {
        id: `esc_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
        nome: nome.trim(),
        descricao: (descricao || '').trim(),
        escopo: escopo || 'empresa',
        empresa: escopo === 'geral' ? 'Todas' : jornadaEngine.normalizarEmpresa(empresa || 'B2 Energia Solar'),
        escala_tipo: escala_tipo || '5x2',
        vigencia_inicio,
        vigencia_fim: vigencia_fim || null,
        carga_horaria_semanal: cargaFinal,
        dias_semana,
        ativa: true,
        criado_por: req.auth.nome,
        criado_em: `${dataBR} ${hora.slice(0, 5)}`
    };

    db.data.escalas.push(novaEscala);
    const afetados = novaEscala.escopo === 'empresa'
        ? db.data.colaboradores.filter(c => c.ativo !== false && jornadaEngine.normalizarEmpresa(c.empresa) === novaEscala.empresa).map(c => ({ id: c.id, nome: c.nome, empresa: jornadaEngine.normalizarEmpresa(c.empresa) }))
        : [];

    registrarHistoricoEscala({
        admin: req.auth,
        acao: 'criacao',
        escala_anterior: null,
        nova_escala: { id: novaEscala.id, nome: novaEscala.nome, carga_horaria_semanal: novaEscala.carga_horaria_semanal },
        vigencia_inicio: novaEscala.vigencia_inicio,
        colaboradores_afetados: afetados
    });
    db.save();
    broadcastEvent('escala_atualizada', { escala_id: novaEscala.id }, 'all');

    res.json({ success: true, escala: novaEscala, carga_calculada: calc, divergencia: div, mensagem: 'Escala criada com sucesso!' });
});

app.put('/api/escalas/:id', requireAdmin, (req, res) => {
    const esc = (db.data.escalas || []).find(e => e.id === req.params.id);
    if (!esc) return res.status(404).json({ error: 'Escala não encontrada.' });

    const {
        nome, descricao, escopo, empresa, escala_tipo,
        vigencia_inicio, vigencia_fim, carga_horaria_semanal,
        dias_semana, confirmar_divergencia
    } = req.body;

    if (!vigencia_inicio) return res.status(400).json({ error: 'Toda alteração deve possuir uma data de vigência.' });

    const diasNovos = dias_semana || esc.dias_semana;
    const calc = jornadaEngine.calcularCargaEscala(diasNovos);
    const cargaFinal = Number(carga_horaria_semanal) > 0 ? Number(carga_horaria_semanal) : calc.horasSemanais;
    const div = jornadaEngine.verificarDivergenciaCarga(cargaFinal, diasNovos);

    if (div.divergente && !confirmar_divergencia) {
        return res.status(409).json({
            requer_confirmacao: true,
            divergencia: div,
            error: div.mensagem
        });
    }

    const anteriorSnapshot = {
        id: esc.id,
        nome: esc.nome,
        carga_horaria_semanal: esc.carga_horaria_semanal,
        vigencia_inicio: esc.vigencia_inicio,
        empresa: esc.empresa
    };

    if (nome) esc.nome = nome.trim();
    if (descricao !== undefined) esc.descricao = String(descricao).trim();
    if (escopo) esc.escopo = escopo;
    if (empresa) esc.empresa = esc.escopo === 'geral' ? 'Todas' : jornadaEngine.normalizarEmpresa(empresa);
    if (escala_tipo) esc.escala_tipo = escala_tipo;
    esc.vigencia_inicio = vigencia_inicio;
    esc.vigencia_fim = vigencia_fim || null;
    esc.carga_horaria_semanal = cargaFinal;
    esc.dias_semana = diasNovos;
    const { dataBR, hora } = getBrasiliaDateTime();
    esc.atualizado_por = req.auth.nome;
    esc.atualizado_em = `${dataBR} ${hora.slice(0, 5)}`;

    const afetados = esc.escopo === 'empresa'
        ? db.data.colaboradores.filter(c => c.ativo !== false && jornadaEngine.normalizarEmpresa(c.empresa) === esc.empresa).map(c => ({ id: c.id, nome: c.nome, empresa: jornadaEngine.normalizarEmpresa(c.empresa) }))
        : [];

    registrarHistoricoEscala({
        admin: req.auth,
        acao: 'edicao',
        escala_anterior: anteriorSnapshot,
        nova_escala: { id: esc.id, nome: esc.nome, carga_horaria_semanal: esc.carga_horaria_semanal, vigencia_inicio: esc.vigencia_inicio },
        vigencia_inicio: esc.vigencia_inicio,
        colaboradores_afetados: afetados
    });
    db.save();
    broadcastEvent('escala_atualizada', { escala_id: esc.id }, 'all');

    res.json({ success: true, escala: esc, carga_calculada: calc, divergencia: div, mensagem: 'Escala atualizada com sucesso!' });
});

app.post('/api/escalas/:id/duplicar', requireAdmin, (req, res) => {
    const orig = (db.data.escalas || []).find(e => e.id === req.params.id);
    if (!orig) return res.status(404).json({ error: 'Escala não encontrada.' });

    const { dataBR, hora, dataISO } = getBrasiliaDateTime();
    const copia = {
        ...JSON.parse(JSON.stringify(orig)),
        id: `esc_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
        nome: `${orig.nome} (Cópia)`,
        vigencia_inicio: req.body?.vigencia_inicio || dataISO,
        vigencia_fim: null,
        ativa: true,
        sistema_padrao: false,
        criado_por: req.auth.nome,
        criado_em: `${dataBR} ${hora.slice(0, 5)}`
    };
    db.data.escalas.push(copia);
    registrarHistoricoEscala({
        admin: req.auth,
        acao: 'duplicacao',
        escala_anterior: { id: orig.id, nome: orig.nome },
        nova_escala: { id: copia.id, nome: copia.nome, carga_horaria_semanal: copia.carga_horaria_semanal },
        vigencia_inicio: copia.vigencia_inicio,
        colaboradores_afetados: []
    });
    db.save();
    res.json({ success: true, escala: copia, mensagem: 'Escala duplicada com sucesso!' });
});

app.post('/api/escalas/:id/status', requireAdmin, (req, res) => {
    const esc = (db.data.escalas || []).find(e => e.id === req.params.id);
    if (!esc) return res.status(404).json({ error: 'Escala não encontrada.' });

    const ativa = Boolean(req.body.ativa);
    esc.ativa = ativa;
    registrarHistoricoEscala({
        admin: req.auth,
        acao: ativa ? 'reativacao' : 'desativacao',
        escala_anterior: { id: esc.id, nome: esc.nome, ativa: !ativa },
        nova_escala: { id: esc.id, nome: esc.nome, ativa },
        vigencia_inicio: esc.vigencia_inicio,
        colaboradores_afetados: []
    });
    db.save();
    broadcastEvent('escala_atualizada', { escala_id: esc.id }, 'all');
    res.json({ success: true, escala: esc, mensagem: ativa ? 'Escala reativada!' : 'Escala desativada com sucesso!' });
});

app.post('/api/escalas/aplicar', requireAdmin, (req, res) => {
    const { escala_id, tipo, empresa, colaborador_ids, vigencia_inicio, vigencia_fim } = req.body;
    const esc = (db.data.escalas || []).find(e => e.id === escala_id && e.ativa !== false);
    if (!esc) return res.status(404).json({ error: 'Escala ativa não encontrada.' });
    if (!vigencia_inicio) return res.status(400).json({ error: 'Informe a data de início da vigência.' });

    const { dataBR, hora, timestamp } = getBrasiliaDateTime();
    const criadas = [];
    const afetados = [];
    let escalaAnteriorResumo = null;

    if (tipo === 'empresa') {
        const empNorm = jornadaEngine.normalizarEmpresa(empresa || esc.empresa);
        const colabsEmp = db.data.colaboradores.filter(c => c.ativo !== false && jornadaEngine.normalizarEmpresa(c.empresa) === empNorm);
        if (colabsEmp.length > 0) {
            const prev = jornadaEngine.resolverEscalaColaborador(db.data, colabsEmp[0], vigencia_inicio);
            escalaAnteriorResumo = { id: prev.escala.id, nome: prev.escala.nome };
        }
        const atrib = {
            id: `atrib_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
            escala_id: esc.id,
            tipo: 'empresa',
            empresa: empNorm,
            colaborador_id: null,
            vigencia_inicio,
            vigencia_fim: vigencia_fim || null,
            ativa: true,
            criado_por: req.auth.nome,
            criado_em: `${dataBR} ${hora.slice(0, 5)}`,
            criado_em_iso: timestamp
        };
        db.data.atribuicoes_escalas.push(atrib);
        criadas.push(atrib);
        colabsEmp.forEach(c => afetados.push({ id: c.id, nome: c.nome, empresa: empNorm }));
    } else if (tipo === 'colaborador' || tipo === 'coletivo') {
        const ids = Array.isArray(colaborador_ids) ? colaborador_ids : (colaborador_ids ? [colaborador_ids] : []);
        if (ids.length === 0) return res.status(400).json({ error: 'Selecione ao menos um colaborador.' });

        for (const cid of ids) {
            const colab = db.data.colaboradores.find(c => c.id === cid);
            if (!colab) continue;
            if (!escalaAnteriorResumo) {
                const prev = jornadaEngine.resolverEscalaColaborador(db.data, colab, vigencia_inicio);
                escalaAnteriorResumo = { id: prev.escala.id, nome: prev.escala.nome };
            }
            const atrib = {
                id: `atrib_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
                escala_id: esc.id,
                tipo: 'colaborador',
                empresa: jornadaEngine.normalizarEmpresa(colab.empresa),
                colaborador_id: colab.id,
                vigencia_inicio,
                vigencia_fim: vigencia_fim || null,
                ativa: true,
                criado_por: req.auth.nome,
                criado_em: `${dataBR} ${hora.slice(0, 5)}`,
                criado_em_iso: timestamp
            };
            db.data.atribuicoes_escalas.push(atrib);
            criadas.push(atrib);
            afetados.push({ id: colab.id, nome: colab.nome, empresa: jornadaEngine.normalizarEmpresa(colab.empresa) });
        }
    } else {
        return res.status(400).json({ error: 'Tipo de aplicação inválido (use empresa, colaborador ou coletivo).' });
    }

    registrarHistoricoEscala({
        admin: req.auth,
        acao: tipo === 'empresa' ? 'aplicacao_empresa' : (afetados.length > 1 ? 'aplicacao_coletiva' : 'aplicacao_individual'),
        escala_anterior: escalaAnteriorResumo,
        nova_escala: { id: esc.id, nome: esc.nome, carga_horaria_semanal: esc.carga_horaria_semanal },
        vigencia_inicio,
        colaboradores_afetados: afetados
    });
    db.save();
    broadcastEvent('escala_atualizada', { escala_id: esc.id, vigencia_inicio }, 'all');

    res.json({
        success: true,
        atribuicoes: criadas,
        colaboradores_afetados: afetados,
        mensagem: `Escala "${esc.nome}" aplicada a ${afetados.length} colaborador(es) a partir de ${formatDateBR(vigencia_inicio)}!`
    });
});

app.get('/api/escalas/historico', requireAdmin, (req, res) => {
    const { empresa, colaborador_id } = req.query;
    let hist = db.data.historico_escalas || [];
    if (empresa && empresa !== 'todas') {
        const empNorm = jornadaEngine.normalizarEmpresa(empresa);
        hist = hist.filter(h => (h.colaboradores_afetados || []).some(c => jornadaEngine.normalizarEmpresa(c.empresa) === empNorm));
    }
    if (colaborador_id) {
        hist = hist.filter(h => (h.colaboradores_afetados || []).some(c => c.id === colaborador_id));
    }
    res.json(hist);
});

// ========================================================
// 14C. TAG RECESSO DE FIM DE ANO (OCORRÊNCIA ADMINISTRATIVA)
// ========================================================
function resolverColaboradoresRecesso(escopo, empresa, colaborador_ids) {
    const ativos = (db.data.colaboradores || []).filter(c => c.ativo !== false);
    if (escopo === 'ambas') return ativos;
    if (escopo === 'empresa') {
        const empNorm = jornadaEngine.normalizarEmpresa(empresa);
        return ativos.filter(c => jornadaEngine.normalizarEmpresa(c.empresa) === empNorm);
    }
    const ids = Array.isArray(colaborador_ids) ? colaborador_ids : [];
    return ativos.filter(c => ids.includes(c.id));
}

function validarConflitosRecesso({ escopo, empresa, colaborador_ids, data_inicio, data_fim, ignorar_id = null }) {
    const alvos = resolverColaboradoresRecesso(escopo, empresa, colaborador_ids);
    const conflitos = [];
    for (const colab of alvos) {
        let cur = data_inicio;
        while (cur <= data_fim) {
            // 1. Duplicidade com outro recesso ativo
            const recExist = (db.data.recessos || []).find(r => {
                if (r.id === ignorar_id || r.status === 'cancelado') return false;
                if (cur < r.data_inicio || cur > r.data_fim) return false;
                const empNorm = jornadaEngine.normalizarEmpresa(colab.empresa);
                return r.escopo === 'ambas' ||
                    (r.escopo === 'empresa' && jornadaEngine.normalizarEmpresa(r.empresa) === empNorm) ||
                    (Array.isArray(r.colaborador_ids) && r.colaborador_ids.includes(colab.id));
            });
            if (recExist) {
                conflitos.push(`${colab.nome} já possui RECESSO DE FIM DE ANO em ${formatDateBR(cur)}.`);
                break;
            }
            // 2. Conflito com férias ativas
            const fer = verificarFeriasAtivas(colab, cur);
            if (fer.emFerias) {
                conflitos.push(`${colab.nome} está em Férias em ${formatDateBR(cur)}.`);
                break;
            }
            // 3. Conflito com atestado médico aprovado
            const atest = jornadaEngine.verificarAtestadoAprovado(db.data, colab, cur);
            if (atest) {
                conflitos.push(`${colab.nome} possui Atestado Médico aprovado em ${formatDateBR(cur)}.`);
                break;
            }
            cur = addDaysISO(cur, 1);
        }
    }
    return { alvos, conflitos };
}

app.get('/api/recessos', requireAuth, (req, res) => {
    const { empresa, colaborador_id, status } = req.query;
    let list = db.data.recessos || [];

    if (req.auth.perfil !== 'admin') {
        const empNorm = jornadaEngine.normalizarEmpresa(req.auth.empresa);
        list = list.filter(r =>
            r.status !== 'cancelado' && (
                r.escopo === 'ambas' ||
                (r.escopo === 'empresa' && jornadaEngine.normalizarEmpresa(r.empresa) === empNorm) ||
                (Array.isArray(r.colaborador_ids) && r.colaborador_ids.includes(req.auth.id))
            )
        );
    } else {
        if (empresa && empresa !== 'todas') {
            const empNorm = jornadaEngine.normalizarEmpresa(empresa);
            list = list.filter(r => r.escopo === 'ambas' || jornadaEngine.normalizarEmpresa(r.empresa) === empNorm);
        }
        if (colaborador_id) {
            const c = db.data.colaboradores.find(x => x.id === colaborador_id);
            const empNorm = c ? jornadaEngine.normalizarEmpresa(c.empresa) : null;
            list = list.filter(r =>
                r.escopo === 'ambas' ||
                (empNorm && r.escopo === 'empresa' && jornadaEngine.normalizarEmpresa(r.empresa) === empNorm) ||
                (Array.isArray(r.colaborador_ids) && r.colaborador_ids.includes(colaborador_id))
            );
        }
        if (status && status !== 'todos') {
            list = list.filter(r => r.status === status);
        }
    }
    res.json(list);
});

app.post('/api/recessos', requireAdmin, (req, res) => {
    const { escopo, empresa, colaborador_ids, data_inicio, data_fim, modalidade, observacoes } = req.body;
    if (!data_inicio || !data_fim) return res.status(400).json({ error: 'Informe a data inicial e a data final do recesso.' });
    if (data_fim < data_inicio) return res.status(400).json({ error: 'A data final não pode ser anterior à data inicial.' });

    const escopoFinal = ['colaborador', 'empresa', 'ambas'].includes(escopo) ? escopo : 'empresa';
    const { alvos, conflitos } = validarConflitosRecesso({
        escopo: escopoFinal, empresa, colaborador_ids, data_inicio, data_fim
    });
    if (alvos.length === 0) return res.status(400).json({ error: 'Nenhum colaborador ativo selecionado para o recesso.' });
    if (conflitos.length > 0) {
        return res.status(409).json({
            error: `Conflito detectado: ${conflitos.slice(0, 3).join(' | ')}`,
            conflitos
        });
    }

    const { dataBR, hora } = getBrasiliaDateTime();
    const novo = {
        id: `rec_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
        nome: 'RECESSO DE FIM DE ANO',
        cor: '#7c3aed',
        categoria: 'Ocorrência administrativa',
        escopo: escopoFinal,
        empresa: escopoFinal === 'ambas' ? 'Ambas as Empresas' : (escopoFinal === 'empresa' ? jornadaEngine.normalizarEmpresa(empresa) : 'Individual'),
        colaborador_ids: escopoFinal === 'colaborador' ? alvos.map(c => c.id) : alvos.map(c => c.id),
        colaboradores_nomes: alvos.map(c => c.nome),
        data_inicio,
        data_fim,
        modalidade: modalidade === 'banco_horas' ? 'banco_horas' : 'remunerado',
        observacoes: (observacoes || '').trim(),
        status: 'ativo',
        criado_por: req.auth.nome,
        criado_em: `${dataBR} ${hora.slice(0, 5)}`
    };

    db.data.recessos.unshift(novo);
    db.save();
    broadcastEvent('recesso_atualizado', { recesso_id: novo.id }, 'all');

    res.json({ success: true, recesso: novo, mensagem: `RECESSO DE FIM DE ANO lançado para ${alvos.length} colaborador(es) (${formatDateBR(data_inicio)} a ${formatDateBR(data_fim)})!` });
});

app.put('/api/recessos/:id', requireAdmin, (req, res) => {
    const rec = (db.data.recessos || []).find(r => r.id === req.params.id);
    if (!rec) return res.status(404).json({ error: 'Lançamento de recesso não encontrado.' });

    const { escopo, empresa, colaborador_ids, data_inicio, data_fim, modalidade, observacoes } = req.body;
    const escopoFinal = ['colaborador', 'empresa', 'ambas'].includes(escopo) ? escopo : rec.escopo;
    const ini = data_inicio || rec.data_inicio;
    const fim = data_fim || rec.data_fim;
    if (fim < ini) return res.status(400).json({ error: 'A data final não pode ser anterior à data inicial.' });

    const { alvos, conflitos } = validarConflitosRecesso({
        escopo: escopoFinal,
        empresa: empresa || rec.empresa,
        colaborador_ids: colaborador_ids || rec.colaborador_ids,
        data_inicio: ini,
        data_fim: fim,
        ignorar_id: rec.id
    });
    if (conflitos.length > 0) {
        return res.status(409).json({ error: `Conflito detectado: ${conflitos.slice(0, 3).join(' | ')}`, conflitos });
    }

    const { dataBR, hora } = getBrasiliaDateTime();
    rec.escopo = escopoFinal;
    rec.empresa = escopoFinal === 'ambas' ? 'Ambas as Empresas' : (escopoFinal === 'empresa' ? jornadaEngine.normalizarEmpresa(empresa || rec.empresa) : 'Individual');
    rec.colaborador_ids = alvos.map(c => c.id);
    rec.colaboradores_nomes = alvos.map(c => c.nome);
    rec.data_inicio = ini;
    rec.data_fim = fim;
    if (modalidade) rec.modalidade = modalidade === 'banco_horas' ? 'banco_horas' : 'remunerado';
    if (observacoes !== undefined) rec.observacoes = String(observacoes).trim();
    rec.atualizado_por = req.auth.nome;
    rec.atualizado_em = `${dataBR} ${hora.slice(0, 5)}`;

    db.save();
    broadcastEvent('recesso_atualizado', { recesso_id: rec.id }, 'all');
    res.json({ success: true, recesso: rec, mensagem: 'Recesso atualizado com sucesso!' });
});

app.post('/api/recessos/:id/cancelar', requireAdmin, (req, res) => {
    const rec = (db.data.recessos || []).find(r => r.id === req.params.id);
    if (!rec) return res.status(404).json({ error: 'Lançamento de recesso não encontrado.' });

    const { dataBR, hora } = getBrasiliaDateTime();
    rec.status = 'cancelado';
    rec.cancelado_por = req.auth.nome;
    rec.cancelado_em = `${dataBR} ${hora.slice(0, 5)}`;
    db.save();
    broadcastEvent('recesso_atualizado', { recesso_id: rec.id }, 'all');
    res.json({ success: true, recesso: rec, mensagem: 'Lançamento de recesso cancelado com sucesso!' });
});

// ========================================================
// 15. MONITOR AUTOMÁTICO DE PONTO OBRIGATÓRIO (A CADA 60s)
// ========================================================
function executarMonitorPontoObrigatorio() {
    try {
        const { dataISO, hora, diaSemanaNum } = getBrasiliaDateTime();
        if (diaSemanaNum === 0 || diaSemanaNum === 6) return; // Somente dias úteis

        const [h] = hora.split(':').map(Number);
        if (h < 7 || h >= 21) return; // Janela operacional

        if (!db.data.alertas_enviados_dia) db.data.alertas_enviados_dia = {};
        // Limpa chaves de dias anteriores
        Object.keys(db.data.alertas_enviados_dia).forEach(k => {
            if (!k.startsWith(dataISO)) delete db.data.alertas_enviados_dia[k];
        });

        let alterou = false;
        const ativos = db.data.colaboradores.filter(c => c.ativo !== false);

        for (const colab of ativos) {
            const pendencia = verificarPendenciasObrigatorias(colab, dataISO, hora, diaSemanaNum);
            if (!pendencia) continue;

            // 1. Notificar o colaborador automaticamente (1x por etapa por dia)
            const chaveColab = `${dataISO}:${colab.id}:${pendencia.etapa}`;
            if (!db.data.alertas_enviados_dia[chaveColab]) {
                db.data.alertas_enviados_dia[chaveColab] = true;
                alterou = true;
                criarENotificar({
                    destinatario_id: colab.id,
                    tipo: 'ponto_pendente',
                    titulo: `⏰ ${pendencia.titulo}`,
                    mensagem: pendencia.mensagem,
                    meta: { data: dataISO, etapa: pendencia.etapa, obrigatorio: true }
                });
            }

            // 2. Se entrada estiver atrasada 30+ min sem registro, notificar também o RH (1x por dia)
            if (pendencia.etapa === 'entrada' && pendencia.atrasoMinutos >= 30) {
                const chaveRh = `${dataISO}:admin:${colab.id}:entrada_atrasada`;
                if (!db.data.alertas_enviados_dia[chaveRh]) {
                    db.data.alertas_enviados_dia[chaveRh] = true;
                    alterou = true;
                    criarENotificar({
                        destinatario_id: 'admin',
                        tipo: 'ponto_pendente',
                        titulo: '⚠️ Colaborador Sem Registro de Entrada',
                        mensagem: `${colab.nome} ainda não bateu o ponto de entrada hoje (${dataISO}). O colaborador já foi notificado automaticamente.`,
                        meta: { colaborador_id: colab.id, data: dataISO, etapa: 'entrada' }
                    });
                }
            }
        }

        if (alterou) db.save();
    } catch (e) {
        console.error('[MONITOR PONTO] Erro:', e.message);
    }
}

async function iniciarServidor() {
    await db.syncFromCloud();

    // Atualiza VAPID se veio da nuvem
    if (webpush && db.data.vapid_keys?.publicKey && db.data.vapid_keys?.privateKey) {
        vapidKeys = db.data.vapid_keys;
        try {
            webpush.setVapidDetails('mailto:rh@b2energiasolar.com.br', vapidKeys.publicKey, vapidKeys.privateKey);
        } catch (e) {}
    }

    setInterval(executarMonitorPontoObrigatorio, 60 * 1000);
    setTimeout(executarMonitorPontoObrigatorio, 10 * 1000);

    // Keep-alive automático em produção (Render Free Tier dorme após 15 min sem tráfego)
    const publicUrl = process.env.RENDER_EXTERNAL_URL || (process.env.NODE_ENV === 'production' ? 'https://b2-ponto-app.onrender.com' : null);
    if (publicUrl) {
        const httpsMod = require('https');
        const pingSelf = () => {
            try {
                httpsMod.get(`${publicUrl.replace(/\/$/, '')}/api/version`, { timeout: 15000 }, (r) => {
                    r.resume();
                }).on('error', () => {});
            } catch {}
        };
        setInterval(pingSelf, 9 * 60 * 1000); // a cada 9 minutos
        console.log(`💓 [KEEP-ALIVE] Auto-ping ativo a cada 9 min em ${publicUrl}/api/version`);
    }

    app.listen(PORT, () => {
        console.log(`🚀 [B2 PONTO APP] Servidor v${APP_VERSION} rodando com sucesso em http://localhost:${PORT}`);
    });
}

iniciarServidor();
