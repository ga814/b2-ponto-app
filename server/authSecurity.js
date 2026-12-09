const crypto = require('crypto');
const path = require('path');
const db = require('./database');
const { normalizarEmpresa } = require('./jornadaEngine');

function getSecret() {
    if (!db.data.auth_secret) {
        db.data.auth_secret = crypto.randomBytes(32).toString('hex');
        db.saveLocalOnly();
    }
    return process.env.AUTH_SECRET || db.data.auth_secret;
}

function b64urlEncode(obj) {
    return Buffer.from(JSON.stringify(obj), 'utf-8').toString('base64url');
}

function b64urlDecode(str) {
    try {
        return JSON.parse(Buffer.from(String(str), 'base64url').toString('utf-8'));
    } catch {
        return null;
    }
}

function hmacSign(payloadB64) {
    return crypto.createHmac('sha256', getSecret()).update(payloadB64).digest('base64url');
}

function signSessionToken(user, ttlSeconds = 30 * 24 * 3600) {
    const now = Math.floor(Date.now() / 1000);
    const payload = {
        typ: 'session',
        id: user.id,
        perfil: user.perfil || 'colaborador',
        empresa: normalizarEmpresa(user.empresa),
        nome: user.nome,
        iat: now,
        exp: now + ttlSeconds
    };
    const p = b64urlEncode(payload);
    return `${p}.${hmacSign(p)}`;
}

function verifySessionToken(token) {
    if (!token || typeof token !== 'string' || !token.includes('.')) return null;
    const [p, sig] = token.split('.');
    if (!p || !sig) return null;
    const expected = hmacSign(p);
    if (sig.length !== expected.length) return null;
    if (!crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(expected))) return null;

    const payload = b64urlDecode(p);
    if (!payload || payload.typ !== 'session' || !payload.id) return null;
    if (payload.exp && payload.exp < Math.floor(Date.now() / 1000)) return null;

    const colab = (db.data.colaboradores || []).find(c => c.id === payload.id);
    if (!colab || colab.ativo === false) return null;

    return {
        id: colab.id,
        perfil: colab.perfil || 'colaborador',
        empresa: normalizarEmpresa(colab.empresa),
        nome: colab.nome
    };
}

function signDownloadToken(filename, user, ttlSeconds = 300) {
    const safeName = path.basename(String(filename || '')).replace(/[^a-zA-Z0-9._-]/g, '_');
    const now = Math.floor(Date.now() / 1000);
    const payload = {
        typ: 'dl',
        f: safeName,
        uid: user.id,
        perfil: user.perfil || 'colaborador',
        iat: now,
        exp: now + ttlSeconds
    };
    const p = b64urlEncode(payload);
    return `${p}.${hmacSign(p)}`;
}

function verifyDownloadToken(token, filename) {
    if (!token || typeof token !== 'string' || !token.includes('.')) return null;
    const [p, sig] = token.split('.');
    if (!p || !sig) return null;
    const expected = hmacSign(p);
    if (sig.length !== expected.length) return null;
    if (!crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(expected))) return null;

    const payload = b64urlDecode(p);
    if (!payload || payload.typ !== 'dl') return null;
    if (payload.exp && payload.exp < Math.floor(Date.now() / 1000)) return null;

    const safeName = path.basename(String(filename || '')).replace(/[^a-zA-Z0-9._-]/g, '_');
    if (payload.f !== safeName) return null;

    const colab = (db.data.colaboradores || []).find(c => c.id === payload.uid);
    if (!colab || colab.ativo === false) return null;

    return {
        id: colab.id,
        perfil: colab.perfil || 'colaborador',
        empresa: normalizarEmpresa(colab.empresa),
        nome: colab.nome
    };
}

function attachAuth(req, res, next) {
    const authHeader = req.headers.authorization || '';
    let rawToken = null;
    if (authHeader.startsWith('Bearer ')) {
        rawToken = authHeader.slice(7).trim();
    } else if (req.query && req.query.token) {
        rawToken = String(req.query.token).trim();
    }
    req.auth = rawToken ? verifySessionToken(rawToken) : null;
    next();
}

function requireAuth(req, res, next) {
    if (!req.auth) {
        return res.status(401).json({ error: 'Autenticação obrigatória. Faça login novamente.' });
    }
    next();
}

function requireAdmin(req, res, next) {
    if (!req.auth) {
        return res.status(401).json({ error: 'Autenticação obrigatória. Faça login novamente.' });
    }
    if (req.auth.perfil !== 'admin') {
        return res.status(403).json({ error: 'Acesso negado: apenas administradores autorizados podem realizar esta ação.' });
    }
    next();
}

function encontrarDonoDoAnexo(data, safeName) {
    const colecoes = [
        { key: 'holerites', tipo: 'holerite' },
        { key: 'certificados', tipo: 'certificado' },
        { key: 'documentos_assinados', tipo: 'documento' },
        { key: 'folhas_ponto', tipo: 'folha_ponto' },
        { key: 'atestados', tipo: 'atestado' }
    ];
    const colabMap = new Map((data.colaboradores || []).map(c => [c.id, c]));

    for (const { key, tipo } of colecoes) {
        const arr = data[key] || [];
        for (const doc of arr) {
            const stored = doc.arquivo_armazenado ? path.basename(String(doc.arquivo_armazenado)) : null;
            const urlBase = doc.arquivo_url ? path.basename(String(doc.arquivo_url).split('?')[0]) : null;
            const nomeBase = doc.arquivo_nome ? path.basename(String(doc.arquivo_nome)).replace(/[^a-zA-Z0-9._-]/g, '_') : null;
            if (safeName === stored || safeName === urlBase || safeName === nomeBase) {
                const owner = doc.colaborador_id ? colabMap.get(doc.colaborador_id) : null;
                return {
                    found: true,
                    tipo,
                    doc,
                    ownerId: owner ? owner.id : null,
                    empresa: owner ? normalizarEmpresa(owner.empresa) : (doc.empresa || null),
                    vinculoPendente: !owner || Boolean(doc.vinculo_pendente)
                };
            }
        }
    }
    return { found: false, ownerId: null, empresa: null, vinculoPendente: true };
}

function anexarUrlAssinada(doc, user) {
    if (!doc) return doc;
    const copy = { ...doc };
    let stored = copy.arquivo_armazenado;
    if (!stored && copy.arquivo_url) {
        stored = path.basename(String(copy.arquivo_url).split('?')[0]);
    }
    if (stored && user) {
        const dlToken = signDownloadToken(stored, user, 300);
        copy.arquivo_url = `/api/anexos/${encodeURIComponent(stored)}?dl_token=${encodeURIComponent(dlToken)}`;
        copy.download_url = `/api/anexos/${encodeURIComponent(stored)}?download=1&dl_token=${encodeURIComponent(dlToken)}`;
    } else if (!stored) {
        copy.arquivo_url = null;
        copy.download_url = null;
    }
    return copy;
}

module.exports = {
    signSessionToken,
    verifySessionToken,
    signDownloadToken,
    verifyDownloadToken,
    attachAuth,
    requireAuth,
    requireAdmin,
    encontrarDonoDoAnexo,
    anexarUrlAssinada
};
