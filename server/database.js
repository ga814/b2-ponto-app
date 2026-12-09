const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const https = require('https');
const { ensureEscalasPadrao, normalizarEmpresa } = require('./jornadaEngine');

const DB_PATH = path.join(__dirname, '..', 'data', 'ponto_database.json');
const ANEXOS_DIR = path.join(__dirname, '..', 'data', 'anexos');

function getDefaultData() {
    const colabs = [
        { id: 'colab_1', matricula: '0001', nome: 'Gabriel Vinicius Serpa', cpf: '188.297.587-10', data_nascimento: '1996-05-14', cargo: 'Diretor / Engenheiro', setor: 'Administrativo', empresa: 'B2 Energia Solar', data_admissao: '2022-01-10', carga_horaria: 42, perfil: 'admin' },
        { id: 'colab_2', matricula: '0005', nome: 'Elizangela Vesfal', cpf: '222.222.222-22', data_nascimento: '1988-10-22', cargo: 'Gestão de RH / Operações', setor: 'Administrativo', empresa: 'B2 Energia Solar', data_admissao: '2023-03-15', carga_horaria: 42, perfil: 'admin' },
        { id: 'colab_3', matricula: '0004', nome: 'Gabriel Barboza', cpf: '333.333.333-33', data_nascimento: '1995-07-18', cargo: 'Coordenador Comercial / Vendas', setor: 'Comercial', empresa: 'B2 Energia Solar', data_admissao: '2023-05-02', carga_horaria: 42, perfil: 'admin' },
        { id: 'colab_4', matricula: '0009', nome: 'Cristiano Evangelista', cpf: '444.444.444-44', data_nascimento: '1992-09-08', cargo: 'Engenharia / Projetos', setor: 'Técnico', empresa: 'B2 Energia Solar', data_admissao: '2023-06-01', carga_horaria: 42, perfil: 'admin' },
        { id: 'colab_5', matricula: '0003', nome: 'Gabriel Henry Barboza', cpf: '555.555.555-55', data_nascimento: '2001-11-05', cargo: 'Assistente Técnico', setor: 'Técnico', empresa: 'B2 Energia Solar', data_admissao: '2023-08-10', carga_horaria: 42, perfil: 'colaborador' },
        { id: 'colab_6', matricula: '0013', nome: 'Leonardo Amorim', cpf: '666.666.666-66', data_nascimento: '1997-12-19', cargo: 'Operador / Produção', setor: 'Produção', empresa: 'LB Blocos Leves', data_admissao: '2023-11-20', carga_horaria: 42, perfil: 'colaborador' },
        { id: 'colab_7', matricula: '0017', nome: 'Adriel dos Santos Pereira', cpf: '777.777.777-77', data_nascimento: '1999-04-25', cargo: 'Instalador Solar', setor: 'Instalação', empresa: 'B2 Energia Solar', data_admissao: '2024-01-15', carga_horaria: 42, perfil: 'colaborador' },
        { id: 'colab_8', matricula: '0012', nome: 'Allef da Silva de Souza', cpf: '888.888.888-88', data_nascimento: '2000-08-30', cargo: 'Instalador Solar', setor: 'Instalação', empresa: 'B2 Energia Solar', data_admissao: '2024-02-01', carga_horaria: 42, perfil: 'colaborador' },
        { id: 'colab_9', matricula: '0015', nome: 'Grazielly Siqueira', cpf: '999.999.999-99', data_nascimento: '1998-03-12', cargo: 'Financeiro / Apoio', setor: 'Administrativo', empresa: 'B2 Energia Solar', data_admissao: '2024-03-01', carga_horaria: 42, perfil: 'colaborador' }
    ].map(c => {
        const cpfLimpo = c.cpf.replace(/\D/g, '');
        return {
            ...c,
            senha: cpfLimpo,
            primeiro_acesso: true,
            ativo: true,
            dispensado_ponto: false
        };
    });

    return {
        colaboradores: colabs,
        locais: [
            {
                id: 'loc_sede_b2',
                nome: 'Sede B2 Energia Solar & LB Blocos',
                empresa: 'B2 Energia Solar',
                endereco: 'Rua José Freitas Portão Branco, 73 - Serra/ES',
                latitude: -20.2078,
                longitude: -40.2869,
                raio_metros: 250
            }
        ],
        pontos: [],
        solicitacoes_inclusao: [],
        atestados: [],
        ferias_solicitacoes: [],
        holerites: [],
        certificados: [],
        documentos_assinados: [],
        notificacoes: [],
        push_subscriptions: [],
        alertas_enviados_dia: {},
        folhas_ponto: []
    };
}

function githubRequest(method, apiPath, token, bodyObj = null) {
    return new Promise((resolve, reject) => {
        const payload = bodyObj ? JSON.stringify(bodyObj) : null;
        const headers = {
            'Authorization': `token ${token}`,
            'User-Agent': 'B2-Ponto-Cloud-DB',
            'Accept': 'application/vnd.github.v3+json'
        };
        if (payload) {
            headers['Content-Type'] = 'application/json';
            headers['Content-Length'] = Buffer.byteLength(payload);
        }

        const req = https.request({
            hostname: 'api.github.com',
            path: apiPath,
            method,
            headers,
            timeout: 30000
        }, res => {
            let data = '';
            res.on('data', chunk => data += chunk);
            res.on('end', () => {
                let json = null;
                try { json = JSON.parse(data); } catch {}
                resolve({ status: res.statusCode, data: json, raw: data });
            });
        });

        req.on('error', reject);
        req.on('timeout', () => {
            req.destroy();
            reject(new Error('GitHub Cloud DB timeout'));
        });
        if (payload) req.write(payload);
        req.end();
    });
}

class Database {
    constructor() {
        this.cloudSha = null;
        this.syncTimer = null;
        this.syncInProgress = false;
        this.pendingSync = false;
        this.load();
    }

    ensureCollections() {
        if (!this.data.colaboradores) this.data.colaboradores = [];
        if (!this.data.locais) this.data.locais = [];
        if (!this.data.pontos) this.data.pontos = [];
        if (!this.data.solicitacoes_inclusao) this.data.solicitacoes_inclusao = [];
        if (!this.data.atestados) this.data.atestados = [];
        if (!this.data.ferias_solicitacoes) this.data.ferias_solicitacoes = [];
        if (!this.data.holerites) this.data.holerites = [];
        if (!this.data.certificados) this.data.certificados = [];
        if (!this.data.documentos_assinados) this.data.documentos_assinados = [];
        if (!this.data.notificacoes) this.data.notificacoes = [];
        if (!this.data.push_subscriptions) this.data.push_subscriptions = [];
        if (!this.data.alertas_enviados_dia) this.data.alertas_enviados_dia = {};
        if (!this.data.folhas_ponto) this.data.folhas_ponto = [];
        if (!this.data.escalas) this.data.escalas = [];
        if (!this.data.atribuicoes_escalas) this.data.atribuicoes_escalas = [];
        if (!this.data.historico_escalas) this.data.historico_escalas = [];
        if (!this.data.recessos) this.data.recessos = [];
        if (!this.data.auth_secret) {
            this.data.auth_secret = crypto.randomBytes(32).toString('hex');
        }

        // Garante escalas padrão (legado até 15/12/2026 + B2 42h e LB 44h a partir de 16/12/2026)
        ensureEscalasPadrao(this.data);

        // Revisão automática de privacidade e vinculação de documentos (LGPD)
        const colabMap = new Map((this.data.colaboradores || []).map(c => [c.id, c]));
        const colecoesDocs = ['holerites', 'certificados', 'documentos_assinados', 'folhas_ponto', 'atestados'];
        for (const colKey of colecoesDocs) {
            const arr = this.data[colKey] || [];
            for (const doc of arr) {
                const owner = doc.colaborador_id ? colabMap.get(doc.colaborador_id) : null;
                if (!owner) {
                    doc.vinculo_pendente = true;
                } else {
                    doc.vinculo_pendente = false;
                    doc.empresa = normalizarEmpresa(owner.empresa);
                    if (colKey === 'folhas_ponto') {
                        doc.colaborador_empresa = normalizarEmpresa(owner.empresa);
                        if (doc.arquivo_url && doc.arquivo_url.startsWith('/folhas_pdf/')) {
                            const base = path.basename(doc.arquivo_url);
                            doc.arquivo_armazenado = doc.arquivo_armazenado || base;
                            doc.arquivo_url = `/api/anexos/${doc.arquivo_armazenado}`;
                        }
                    }
                }
            }
        }
    }

    load() {
        try {
            if (fs.existsSync(DB_PATH)) {
                this.data = JSON.parse(fs.readFileSync(DB_PATH, 'utf-8'));
                this.ensureCollections();
            } else {
                this.data = getDefaultData();
                this.saveLocalOnly();
            }
        } catch (e) {
            this.data = getDefaultData();
            this.saveLocalOnly();
        }
    }

    saveLocalOnly() {
        try {
            const dir = path.dirname(DB_PATH);
            if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
            fs.writeFileSync(DB_PATH, JSON.stringify(this.data, null, 2), 'utf-8');
        } catch (e) {
            console.error('Erro ao salvar banco local:', e.message);
        }
    }

    save() {
        this.saveLocalOnly();
        this.scheduleCloudSync();
    }

    getCloudConfig() {
        const token = process.env.GITHUB_DB_TOKEN;
        const repo = process.env.GITHUB_DB_REPO || 'ga814/b2-ponto-db';
        if (!token || !repo) return null;
        return { token, repo };
    }

    async syncFromCloud() {
        const cfg = this.getCloudConfig();
        if (!cfg) {
            console.log('[CLOUD DB] GITHUB_DB_TOKEN não configurado — operando em modo local.');
            return false;
        }
        try {
            const res = await githubRequest('GET', `/repos/${cfg.repo}/contents/ponto_database.json`, cfg.token);
            if (res.status === 200 && res.data && res.data.content) {
                this.cloudSha = res.data.sha;
                const decoded = Buffer.from(res.data.content.replace(/\n/g, ''), 'base64').toString('utf-8');
                const parsed = JSON.parse(decoded);
                if (parsed && Array.isArray(parsed.colaboradores) && parsed.colaboradores.length > 0) {
                    this.data = parsed;
                    this.ensureCollections();
                    this.saveLocalOnly();
                    console.log(`☁️ [CLOUD DB] Banco carregado da nuvem (${cfg.repo}) com ${this.data.colaboradores.length} colaboradores e ${this.data.pontos.length} pontos.`);
                    return true;
                }
            } else if (res.status === 404) {
                console.log(`☁️ [CLOUD DB] Primeiro boot em ${cfg.repo} — enviando snapshot inicial...`);
                await this.pushToCloud();
                return true;
            } else {
                console.warn('[CLOUD DB] Resposta inesperada ao carregar da nuvem:', res.status);
            }
        } catch (e) {
            console.error('[CLOUD DB] Erro ao carregar banco da nuvem (usando cópia local):', e.message);
        }
        return false;
    }

    scheduleCloudSync() {
        if (!this.getCloudConfig()) return;
        if (this.syncTimer) clearTimeout(this.syncTimer);
        this.syncTimer = setTimeout(() => {
            this.syncTimer = null;
            this.pushToCloud().catch(err => console.error('[CLOUD DB] Erro sync:', err.message));
        }, 1500);
    }

    async pushToCloud(isRetry = false) {
        const cfg = this.getCloudConfig();
        if (!cfg) return;

        if (this.syncInProgress) {
            this.pendingSync = true;
            return;
        }
        this.syncInProgress = true;

        try {
            if (!this.cloudSha) {
                const meta = await githubRequest('GET', `/repos/${cfg.repo}/contents/ponto_database.json`, cfg.token);
                if (meta.status === 200 && meta.data?.sha) {
                    this.cloudSha = meta.data.sha;
                }
            }

            const jsonStr = JSON.stringify(this.data, null, 2);
            const body = {
                message: `sync: b2-ponto db (${new Date().toISOString()})`,
                content: Buffer.from(jsonStr, 'utf-8').toString('base64')
            };
            if (this.cloudSha) body.sha = this.cloudSha;

            const putRes = await githubRequest('PUT', `/repos/${cfg.repo}/contents/ponto_database.json`, cfg.token, body);
            if (putRes.status === 200 || putRes.status === 201) {
                this.cloudSha = putRes.data?.content?.sha || this.cloudSha;
            } else if (putRes.status === 409 && !isRetry) {
                this.cloudSha = null;
                this.syncInProgress = false;
                return await this.pushToCloud(true);
            } else {
                console.warn('[CLOUD DB] Falha ao salvar na nuvem:', putRes.status, putRes.data?.message || '');
            }
        } catch (e) {
            console.error('[CLOUD DB] Exceção ao salvar na nuvem:', e.message);
        } finally {
            this.syncInProgress = false;
            if (this.pendingSync) {
                this.pendingSync = false;
                this.scheduleCloudSync();
            }
        }
    }

    generateHash(data) {
        const str = `${data.colaborador_id}|${data.data}|${data.horario}|${data.tipo}|${data.latitude || ''}|${data.longitude || ''}|${Date.now()}`;
        return crypto.createHash('sha256').update(str).digest('hex').toUpperCase();
    }

    async saveAttachment(storedName, buffer) {
        const safeName = path.basename(String(storedName || '')).replace(/[^a-zA-Z0-9._-]/g, '_');
        if (!safeName) throw new Error('Nome de arquivo inválido.');
        if (!fs.existsSync(ANEXOS_DIR)) fs.mkdirSync(ANEXOS_DIR, { recursive: true });
        fs.writeFileSync(path.join(ANEXOS_DIR, safeName), buffer);

        const cfg = this.getCloudConfig();
        if (cfg) {
            try {
                const cloudPath = `/repos/${cfg.repo}/contents/anexos/${encodeURIComponent(safeName)}`;
                let existingSha = null;
                const check = await githubRequest('GET', cloudPath, cfg.token);
                if (check.status === 200 && check.data && check.data.sha) {
                    existingSha = check.data.sha;
                }
                const body = {
                    message: `anexo: ${safeName}`,
                    content: buffer.toString('base64')
                };
                if (existingSha) body.sha = existingSha;
                const putRes = await githubRequest('PUT', cloudPath, cfg.token, body);
                if (putRes.status !== 200 && putRes.status !== 201) {
                    console.warn('[CLOUD ANEXO] Falha ao enviar anexo para nuvem:', safeName, putRes.status, putRes.data?.message || '');
                }
            } catch (e) {
                console.error('[CLOUD ANEXO] Exceção ao enviar anexo para nuvem:', safeName, e.message);
            }
        }
        return safeName;
    }

    async loadAttachment(storedName) {
        const safeName = path.basename(String(storedName || '')).replace(/[^a-zA-Z0-9._-]/g, '_');
        if (!safeName) return null;
        const localPath = path.join(ANEXOS_DIR, safeName);
        if (fs.existsSync(localPath)) {
            return fs.readFileSync(localPath);
        }

        const cfg = this.getCloudConfig();
        if (!cfg) return null;

        try {
            const cloudPath = `/repos/${cfg.repo}/contents/anexos/${encodeURIComponent(safeName)}`;
            const res = await githubRequest('GET', cloudPath, cfg.token);
            if (res.status === 200 && res.data) {
                let b64 = res.data.content ? res.data.content.replace(/\n/g, '') : '';
                if (!b64 && res.data.sha) {
                    // Arquivos > 1MB na API do GitHub precisam ser buscados via Git Blobs API
                    const blobRes = await githubRequest('GET', `/repos/${cfg.repo}/git/blobs/${res.data.sha}`, cfg.token);
                    if (blobRes.status === 200 && blobRes.data && blobRes.data.content) {
                        b64 = blobRes.data.content.replace(/\n/g, '');
                    }
                }
                if (b64) {
                    const buf = Buffer.from(b64, 'base64');
                    if (!fs.existsSync(ANEXOS_DIR)) fs.mkdirSync(ANEXOS_DIR, { recursive: true });
                    fs.writeFileSync(localPath, buf);
                    return buf;
                }
            }
        } catch (e) {
            console.error('[CLOUD ANEXO] Erro ao baixar anexo da nuvem:', safeName, e.message);
        }
        return null;
    }

    async deleteAttachment(storedName) {
        const safeName = path.basename(String(storedName || '')).replace(/[^a-zA-Z0-9._-]/g, '_');
        if (!safeName) return;
        const localPath = path.join(ANEXOS_DIR, safeName);
        try { if (fs.existsSync(localPath)) fs.unlinkSync(localPath); } catch {}

        const cfg = this.getCloudConfig();
        if (!cfg) return;
        try {
            const cloudPath = `/repos/${cfg.repo}/contents/anexos/${encodeURIComponent(safeName)}`;
            const check = await githubRequest('GET', cloudPath, cfg.token);
            if (check.status === 200 && check.data && check.data.sha) {
                await githubRequest('DELETE', cloudPath, cfg.token, {
                    message: `delete anexo: ${safeName}`,
                    sha: check.data.sha
                });
            }
        } catch (e) {
            console.warn('[CLOUD ANEXO] Erro ao remover anexo da nuvem:', safeName, e.message);
        }
    }
}

module.exports = new Database();
