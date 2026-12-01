const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const DB_PATH = path.join(__dirname, '..', 'data', 'ponto_database.json');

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
            ativo: true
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
        holerites: [
            { id: 'hol_1', colaborador_id: 'colab_1', competencia: '10/2026', titulo: 'Holerite Outubro/2026', data_envio: '2026-11-05', assinado: true, assinado_em: '2026-11-06 09:12' },
            { id: 'hol_2', colaborador_id: 'colab_1', competencia: '09/2026', titulo: 'Holerite Setembro/2026', data_envio: '2026-10-05', assinado: true, assinado_em: '2026-10-06 10:30' }
        ],
        certificados: [
            { id: 'cert_1', colaborador_id: 'colab_1', titulo: 'Treinamento NR10 - Segurança em Eletricidade', carga_horaria: '40h', data_emissao: '2026-03-10', validade: '2028-03-10' },
            { id: 'cert_2', colaborador_id: 'colab_1', titulo: 'Treinamento NR35 - Trabalho em Altura', carga_horaria: '16h', data_emissao: '2026-04-15', validade: '2028-04-15' }
        ],
        documentos_assinados: [
            { id: 'doc_1', colaborador_id: 'colab_1', titulo: 'Contrato de Trabalho & Acordo de Compensação', data_assinatura: '2022-01-10', status: 'Válido' },
            { id: 'doc_2', colaborador_id: 'colab_1', titulo: 'Termo de Entrega de EPI & Ferramentas', data_assinatura: '2026-01-15', status: 'Válido' }
        ]
    };
}

class Database {
    constructor() {
        this.load();
    }

    load() {
        try {
            if (fs.existsSync(DB_PATH)) {
                this.data = JSON.parse(fs.readFileSync(DB_PATH, 'utf-8'));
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
            } else {
                this.data = getDefaultData();
                this.save();
            }
        } catch (e) {
            this.data = getDefaultData();
            this.save();
        }
    }

    save() {
        try {
            fs.writeFileSync(DB_PATH, JSON.stringify(this.data, null, 2), 'utf-8');
        } catch (e) {
            console.error('Erro ao salvar banco:', e.message);
        }
    }

    generateHash(data) {
        const str = `${data.colaborador_id}|${data.data}|${data.horario}|${data.tipo}|${data.latitude || ''}|${data.longitude || ''}|${Date.now()}`;
        return crypto.createHash('sha256').update(str).digest('hex').toUpperCase();
    }
}

module.exports = new Database();
