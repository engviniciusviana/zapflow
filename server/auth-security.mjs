import crypto from 'node:crypto';
import { db, getSetting, setSetting, uid } from './db.mjs';
import { redeDb, migrarLoginParaRede, ehDono, ID_UNIDADE_PRINCIPAL } from './rede.mjs';
import { registrarAuditoria } from './auditoria.mjs';

const SESSION_COOKIE = 'zapflow_sid';
const SESSION_TTL_MS = 7 * 24 * 60 * 60 * 1000; // 7 days

// Ensure auth tables exist
redeDb.exec(`
  CREATE TABLE IF NOT EXISTS auth_users (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    email TEXT NOT NULL UNIQUE,
    role TEXT NOT NULL DEFAULT 'admin',
    password_hash TEXT NOT NULL,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS auth_sessions (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL,
    token_hash TEXT NOT NULL UNIQUE,
    ip TEXT,
    user_agent TEXT,
    expires_at TEXT NOT NULL,
    created_at TEXT NOT NULL,
    last_seen_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS auth_audit_log (
    id TEXT PRIMARY KEY,
    event TEXT NOT NULL,
    email TEXT,
    ip TEXT,
    user_agent TEXT,
    detail TEXT,
    created_at TEXT NOT NULL
  );

  CREATE INDEX IF NOT EXISTS idx_auth_sessions_token ON auth_sessions(token_hash);
  CREATE INDEX IF NOT EXISTS idx_auth_sessions_user ON auth_sessions(user_id);
`);
// Dono da rede: enxerga e administra todas as empresas e unidades.
try { redeDb.exec('ALTER TABLE auth_users ADD COLUMN dono INTEGER NOT NULL DEFAULT 0'); } catch {}
// Pessoa desativada não entra mais, mas o histórico dela fica.
try { redeDb.exec('ALTER TABLE auth_users ADD COLUMN ativo INTEGER NOT NULL DEFAULT 1'); } catch {}
migrarLoginParaRede();

function sha256(input) {
  return crypto.createHash('sha256').update(String(input)).digest('hex');
}

export function hashPassword(password) {
  const salt = crypto.randomBytes(16).toString('hex');
  const derived = crypto.scryptSync(String(password), salt, 64, { N: 16384, r: 8, p: 1 }).toString('hex');
  return `scrypt$${salt}$${derived}`;
}

export function verifyPassword(password, stored) {
  if (!stored || typeof stored !== 'string') return false;
  const parts = stored.split('$');
  if (parts.length !== 3 || parts[0] !== 'scrypt') return false;
  const [, salt, hex] = parts;
  try {
    const expected = Buffer.from(hex, 'hex');
    const actual = crypto.scryptSync(String(password), salt, expected.length, { N: 16384, r: 8, p: 1 });
    return expected.length === actual.length && crypto.timingSafeEqual(expected, actual);
  } catch {
    return false;
  }
}

export function validatePasswordStrength(password) {
  const s = String(password || '');
  if (s.length < 8) return 'A senha precisa ter pelo menos 8 caracteres.';
  if (s.length > 128) return 'A senha excede o limite máximo de 128 caracteres.';
  if (!/[A-Za-zÀ-ÿ]/.test(s) || !/\d/.test(s)) {
    return 'A senha precisa conter pelo menos uma letra e um número.';
  }
  return null;
}

function getClientIp(req) {
  // req.ip respeita o 'trust proxy' do Express. Ler o primeiro item do
  // X-Forwarded-For deixava qualquer um trocar de "IP" a cada tentativa e
  // driblar o limite de login.
  return req.ip || req.socket?.remoteAddress || 'unknown';
}

function parseCookies(req) {
  const header = req.headers.cookie;
  const out = {};
  if (!header) return out;
  for (const part of header.split(';')) {
    const idx = part.indexOf('=');
    if (idx === -1) continue;
    const k = part.slice(0, idx).trim();
    const v = part.slice(idx + 1).trim();
    if (k) out[k] = decodeURIComponent(v);
  }
  return out;
}

function isHttpsRequest(req) {
  return Boolean(req.secure || String(req.headers['x-forwarded-proto'] || '').toLowerCase().includes('https'));
}

function setSessionCookie(req, res, rawToken) {
  const parts = [
    `${SESSION_COOKIE}=${encodeURIComponent(rawToken)}`,
    'Path=/',
    'HttpOnly',
    'SameSite=Lax',
    `Max-Age=${Math.floor(SESSION_TTL_MS / 1000)}`,
  ];
  if (isHttpsRequest(req)) parts.push('Secure');
  res.setHeader('Set-Cookie', parts.join('; '));
}

function clearSessionCookie(req, res) {
  const parts = [`${SESSION_COOKIE}=`, 'Path=/', 'HttpOnly', 'SameSite=Lax', 'Max-Age=0'];
  if (isHttpsRequest(req)) parts.push('Secure');
  res.setHeader('Set-Cookie', parts.join('; '));
}

function logAudit(event, req, email = null, detail = null) {
  try {
    redeDb.prepare(
      'INSERT INTO auth_audit_log (id, event, email, ip, user_agent, detail, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)'
    ).run(
      uid('aud'),
      event,
      email ? String(email).toLowerCase().slice(0, 160) : null,
      getClientIp(req).slice(0, 80),
      String(req.headers['user-agent'] || '').slice(0, 220),
      detail ? String(detail).slice(0, 300) : null,
      new Date().toISOString()
    );
  } catch {}
  // Entrar, sair, errar a senha e trocar a senha também ficam na auditoria da rede.
  const pessoa = email ? redeDb.prepare('SELECT id, name FROM auth_users WHERE email = ?').get(String(email).toLowerCase()) : null;
  registrarAuditoria({
    tipo: 'login',
    userId: pessoa?.id || req.authUser?.id || null,
    userNome: pessoa?.name || req.authUser?.name || null,
    acao: event,
    metodo: req.method,
    caminho: req.originalUrl?.split('?')[0],
    detalhe: { evento: event, email: email ? String(email).toLowerCase() : null, nota: detail || null },
    ip: getClientIp(req),
    agente: req.headers['user-agent'],
  });
}

function createSession(userId, req) {
  const rawToken = crypto.randomBytes(32).toString('hex');
  const tokenHash = sha256(rawToken);
  const now = new Date();
  const expiresAt = new Date(now.getTime() + SESSION_TTL_MS).toISOString();
  redeDb.prepare(
    'INSERT INTO auth_sessions (id, user_id, token_hash, ip, user_agent, expires_at, created_at, last_seen_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)'
  ).run(
    uid('ses'),
    userId,
    tokenHash,
    getClientIp(req).slice(0, 80),
    String(req.headers['user-agent'] || '').slice(0, 220),
    expiresAt,
    now.toISOString(),
    now.toISOString()
  );
  // Cleanup expired sessions opportunistically
  redeDb.prepare('DELETE FROM auth_sessions WHERE expires_at < ?').run(now.toISOString());
  return rawToken;
}

export function getSessionUser(req) {
  const cookies = parseCookies(req);
  const rawToken = cookies[SESSION_COOKIE];
  if (!rawToken) return null;
  const tokenHash = sha256(rawToken);
  const nowIso = new Date().toISOString();
  const row = redeDb
    .prepare(
      `SELECT s.id as session_id, s.expires_at, u.id, u.name, u.email, u.role
       FROM auth_sessions s
       JOIN auth_users u ON u.id = s.user_id
       WHERE s.token_hash = ? AND s.expires_at > ? AND u.ativo = 1`
    )
    .get(tokenHash, nowIso);
  if (!row) return null;
  redeDb.prepare('UPDATE auth_sessions SET last_seen_at = ? WHERE id = ?').run(nowIso, row.session_id);
  return {
    id: row.id,
    name: row.name,
    email: row.email,
    role: row.role,
    sessionId: row.session_id,
  };
}

export function hasAnyUser() {
  const row = redeDb.prepare('SELECT COUNT(*) as c FROM auth_users').get();
  return Number(row?.c || 0) > 0;
}

// --- In-memory Sliding Window Rate Limiters ---
function createRateLimiter({ windowMs, max }) {
  const hits = new Map();
  return (req, res, next) => {
    const ip = getClientIp(req);
    const now = Date.now();
    const arr = (hits.get(ip) || []).filter((ts) => now - ts < windowMs);
    if (arr.length >= max) {
      const retrySec = Math.max(1, Math.ceil((windowMs - (now - arr[0])) / 1000));
      res.setHeader('Retry-After', String(retrySec));
      return res.status(429).json({
        error: `Muitas tentativas. Aguarde ${retrySec}s antes de tentar novamente.`,
        retryAfterSeconds: retrySec,
      });
    }
    arr.push(now);
    hits.set(ip, arr);
    if (hits.size > 5000) {
      for (const [k, v] of hits.entries()) {
        if (!v.length || now - v[v.length - 1] >= windowMs) hits.delete(k);
      }
    }
    return next();
  };
}

export const authRateLimiter = createRateLimiter({ windowMs: 15 * 60 * 1000, max: 10 });

// Falhas de senha por conta (não por IP): atrás de proxy, o IP vem do X-Forwarded-For e quem está
// na mesma rede consegue trocar a cada tentativa. Por conta, trocar o IP não ajuda a chutar a
// senha de ninguém. O limite é mais alto que o do IP para um chute errado de outra pessoa não
// trancar o dono fácil; acertar a senha zera a conta.
const FALHAS_JANELA_MS = 15 * 60 * 1000;
const FALHAS_MAX = 20;
const falhasDeSenha = new Map();
export function limiteDeSenha(chave) {
  const k = String(chave || '').toLowerCase();
  const agora = Date.now();
  const arr = (falhasDeSenha.get(k) || []).filter((t) => agora - t < FALHAS_JANELA_MS);
  return {
    bloqueadoPor: arr.length >= FALHAS_MAX ? Math.max(1, Math.ceil((FALHAS_JANELA_MS - (agora - arr[0])) / 1000)) : 0,
    falhou() {
      arr.push(Date.now());
      falhasDeSenha.set(k, arr);
      if (falhasDeSenha.size > 10000) for (const [x, v] of falhasDeSenha) if (!v.length || Date.now() - v[v.length - 1] >= FALHAS_JANELA_MS) falhasDeSenha.delete(x);
    },
    acertou() {
      falhasDeSenha.delete(k);
    },
  };
}
const muitasFalhas = (res, seg) => {
  res.setHeader('Retry-After', String(seg));
  return res.status(429).json({ error: `Muitas tentativas de senha nesta conta. Aguarde ${seg}s.`, retryAfterSeconds: seg });
};
/** Confere a senha da pessoa logada com limite por conta. Devolve true, ou já respondeu. */
export function conferirSenhaDaPessoa(req, res, senha, hash, mensagem = 'Senha incorreta.') {
  const lim = limiteDeSenha(`pessoa:${req.authUser?.id || ''}`);
  if (lim.bloqueadoPor) return muitasFalhas(res, lim.bloqueadoPor), false;
  if (!hash || !verifyPassword(String(senha || ''), hash)) {
    lim.falhou();
    res.status(401).json({ error: mensagem });
    return false;
  }
  lim.acertou();
  return true;
}
// Nos testes, a varredura de todas as rotas passa do limite de um uso normal.
const apiRateLimiter = createRateLimiter({ windowMs: 60 * 1000, max: (process.env.NODE_ENV === 'test' && Number(process.env.ZAPFLOW_LIMITE_API)) || 400 });
// O /mcp fica fora da /api; sem limite, dava para testar tokens sem parar.
export const mcpRateLimiter = createRateLimiter({ windowMs: 60 * 1000, max: 120 });

// --- Security Headers Middleware ---
export function securityHeadersMiddleware(req, res, next) {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  res.setHeader('Permissions-Policy', 'camera=(), microphone=(self), geolocation=()');
  res.setHeader('X-XSS-Protection', '0');
  res.setHeader('Cross-Origin-Opener-Policy', 'same-origin');
  // O SDK de rastreamento é carregado pelos sites dos clientes (outra origem); o resto fica só aqui.
  res.setHeader('Cross-Origin-Resource-Policy', req.path === '/t/sdk.js' ? 'cross-origin' : 'same-origin');
  res.setHeader('X-Permitted-Cross-Domain-Policies', 'none');
  if (isHttpsRequest(req)) {
    res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
  }
  res.setHeader(
    'Content-Security-Policy',
    [
      "default-src 'self'",
      "base-uri 'self'",
      "object-src 'none'",
      "frame-ancestors 'none'",
      "frame-src 'none'",
      "form-action 'self'",
      "manifest-src 'self'",
      "worker-src 'self' blob:",
      // Foto de catálogo e de perfil podem vir de qualquer site https; imagem não executa script.
      "img-src 'self' data: blob: https:",
      "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
      "font-src 'self' data: https://fonts.gstatic.com",
      // Sem 'unsafe-inline': um onerror= ou <script> que escapar de algum filtro não roda.
      "script-src 'self'",
      // Só o próprio ZapFlow e os mapas (tiles e fontes do mapa ao vivo): nada mais sai da página.
      "connect-src 'self' https://tiles.openfreemap.org",
      "media-src 'self' blob: data:",
    ].join('; ')
  );
  next();
}

// --- Strict Origin-Checked CORS (no wildcard '*') ---
function isAllowedOrigin(origin, req) {
  if (!origin) return true;
  try {
    const u = new URL(origin);
    const reqHost = String(req.headers.host || '').toLowerCase();
    if (u.host.toLowerCase() === reqHost) return true;
    const configuredUrl = String(process.env.APP_URL || '').trim();
    if (configuredUrl) {
      try {
        if (new URL(configuredUrl).origin === u.origin) return true;
      } catch {}
    }
    // Antes também liberava qualquer origem em localhost ou rede privada: qualquer outro app
    // ou página nessas origens lia a API e mandava POST com a sessão do admin.
    // Acesso pela rede local continua funcionando, porque a origem é o mesmo host da requisição.
    return false;
  } catch {
    return false;
  }
}

// Origem cadastrada em algum site ativo do Rastreamento (campo "origens permitidas").
function isTrackingSiteOrigin(origin) {
  try {
    const rows = db.prepare('SELECT allowed_origins FROM tracking_sites WHERE active = 1').all();
    return rows.some((r) => String(r.allowed_origins || '').split(/[,\s]+/).includes(origin));
  } catch {
    return false;
  }
}

export function strictCorsMiddleware(req, res, next) {
  const origin = req.headers.origin;
  // /t/collect recebe eventos do SDK instalado nos sites dos clientes (outra origem). Sem estes
  // cabeçalhos o navegador barra o envio. Só para origens cadastradas, e sem cookie (sem credenciais):
  // a rota é pública e não dá acesso ao painel.
  if (req.path === '/t/collect' && origin && isTrackingSiteOrigin(origin)) {
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Vary', 'Origin');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, X-ZapFlow-Signature, X-ZapFlow-Timestamp');
    res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
    res.setHeader('Access-Control-Max-Age', '600');
    if (req.method === 'OPTIONS') return res.status(204).end();
    return next();
  }
  if (origin && isAllowedOrigin(origin, req)) {
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Vary', 'Origin');
    res.setHeader('Access-Control-Allow-Credentials', 'true');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, X-Requested-With');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, PATCH, DELETE, OPTIONS');
  }
  if (req.method === 'OPTIONS') {
    return res.status(204).end();
  }
  return next();
}

// --- Bearer API Key / MCP Token verification ---
function verifyBearerToken(req) {
  const auth = String(req.headers.authorization || '');
  if (!auth.startsWith('Bearer ')) return false;
  const raw = auth.slice(7).trim();
  if (!raw) return false;

  // Check MCP token
  const mcpToken = String(getSetting('mcp_token', '') || '');
  if (mcpToken && raw.length === mcpToken.length) {
    try {
      if (crypto.timingSafeEqual(Buffer.from(raw), Buffer.from(mcpToken))) return true;
    } catch {}
  }

  // Check saved API keys table (garimpo_api_keys)
  try {
    const hash = sha256(raw);
    const row = db
      .prepare('SELECT id FROM api_keys WHERE key_hash = ? AND active = 1')
      .get(hash);
    if (row) {
      db.prepare('UPDATE api_keys SET last_used_at = ? WHERE id = ?').run(new Date().toISOString(), row.id);
      return true;
    }
  } catch {}
  return false;
}

// Public API allowlist (strictly minimal!)
const PUBLIC_API_PATHS = new Set([
  '/api/health',
  '/api/auth/status',
  '/api/auth/setup',
  '/api/auth/login',
  '/api/auth/logout',
  '/api/whatsapp/webhook',
  '/api/integrations/google-calendar/callback',
  '/api/integrations/edp/events',
]);

export function requireAuthMiddleware(req, res, next) {
  // As rotas do Express não diferenciam maiúsculas: /API/bootstrap cai em /api/bootstrap.
  // O filtro precisa enxergar o caminho do mesmo jeito, senão /API/... passa sem login.
  const path = req.path.toLowerCase();
  if (!path.startsWith('/api/')) return next();
  if (PUBLIC_API_PATHS.has(path)) return next();

  // Check API rate limit on all API requests
  return apiRateLimiter(req, res, () => {
    // 1) Bearer API Key / MCP token (stateless, no CSRF needed) — só na API pública /api/v1.
    // Antes valia em toda a /api: um token de integração vazado virava acesso de admin.
    if (path.startsWith('/api/v1/') && verifyBearerToken(req)) {
      req.authType = 'bearer';
      return next();
    }

    // 2) HttpOnly session cookie
    const user = getSessionUser(req);
    if (!user) {
      return res.status(401).json({
        error: 'Autenticação necessária para acessar este recurso.',
        code: 'AUTH_REQUIRED',
      });
    }

    // 3) CSRF Origin check on state-changing cookie requests
    if (!['GET', 'HEAD', 'OPTIONS'].includes(req.method)) {
      const origin = req.headers.origin;
      if (origin && !isAllowedOrigin(origin, req)) {
        logAudit('csrf_blocked', req, user.email, `Origin rejeitada: ${origin}`);
        return res.status(403).json({ error: 'Origem da requisição bloqueada por proteção CSRF.' });
      }
    }

    req.authUser = user;
    req.authType = 'session';
    return next();
  });
}

// --- Register Auth Routes ---
export function registerAuthRoutes(app) {
  // Estas rotas são registradas antes do requireAuthMiddleware, então
  // req.authUser ainda não existe aqui: lê a sessão direto do cookie.
  app.use('/api/auth', (req, res, next) => {
    // Mesma proteção CSRF do resto da API: estas rotas ficam antes do requireAuth.
    if (!['GET', 'HEAD', 'OPTIONS'].includes(req.method)) {
      const origin = req.headers.origin;
      if (origin && !isAllowedOrigin(origin, req)) {
        logAudit('csrf_blocked', req, null, `Origin rejeitada: ${origin}`);
        return res.status(403).json({ error: 'Origem da requisição bloqueada por proteção CSRF.' });
      }
    }
    if (!req.authUser) {
      const user = getSessionUser(req);
      if (user) req.authUser = user;
    }
    next();
  });

  app.get('/api/health', (_req, res) => {
    res.json({ ok: true });
  });

  app.get('/api/auth/status', (req, res) => {
    const initialized = hasAnyUser();
    const user = initialized ? getSessionUser(req) : null;
    let sessionsCount = 0;
    if (user) {
      sessionsCount = Number(
        redeDb.prepare('SELECT COUNT(*) as c FROM auth_sessions WHERE user_id = ? AND expires_at > ?')
          .get(user.id, new Date().toISOString())?.c || 0
      );
    }
    res.json({
      initialized,
      authenticated: Boolean(user),
      user: user ? { id: user.id, name: user.name, email: user.email, role: user.role, dono: ehDono(user) } : null,
      security: {
        https: isHttpsRequest(req),
        sessionsCount,
      },
    });
  });

  // First-run account creation + optional initial Company Profile (LOCKED permanently after 1st user!)
  app.post('/api/auth/setup', authRateLimiter, (req, res) => {
    if (hasAnyUser()) {
      logAudit('setup_blocked', req, req.body?.email, 'Tentativa de setup em instância já inicializada');
      return res.status(403).json({ error: 'Esta instalação já possui uma conta administradora. Faça login.' });
    }

    const name = String(req.body?.name || '').trim();
    const email = String(req.body?.email || '').trim().toLowerCase();
    const password = String(req.body?.password || '');
    if (!name || name.length < 2) {
      return res.status(400).json({ error: 'Informe seu nome completo.' });
    }
    if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      return res.status(400).json({ error: 'Informe um e-mail válido.' });
    }
    const pwdErr = validatePasswordStrength(password);
    if (pwdErr) return res.status(400).json({ error: pwdErr });

    const now = new Date().toISOString();
    const id = uid('usr');
    redeDb.prepare(
      'INSERT INTO auth_users (id, name, email, role, password_hash, dono, created_at, updated_at) VALUES (?, ?, ?, ?, ?, 1, ?, ?)'
    ).run(id, name.slice(0, 120), email.slice(0, 160), 'admin', hashPassword(password), now, now);

    // Sync operator profile in system_config
    const sysCfg = getSetting('system_config', {}) || {};
    setSetting('system_config', {
      ...sysCfg,
      operatorName: name.slice(0, 120),
      operatorEmail: email.slice(0, 160),
    });

    // Save initial Company Profile if provided during onboarding!
    if (req.body?.companyProfile && typeof req.body.companyProfile === 'object') {
      const cp = req.body.companyProfile;
      const cleanList = (val) => {
        if (Array.isArray(val)) return val.map((x) => String(x || '').trim()).filter(Boolean).slice(0, 80);
        if (typeof val === 'string') return val.split(/[\n,;]+/).map((x) => x.trim()).filter(Boolean).slice(0, 80);
        return [];
      };
      setSetting('company_profile', {
        companyName: String(cp.companyName || '').trim().slice(0, 120),
        segment: String(cp.segment || '').trim().slice(0, 120),
        whatWeDo: String(cp.whatWeDo || '').trim().slice(0, 1200),
        whoWeServe: String(cp.whoWeServe || '').trim().slice(0, 1000),
        differentials: String(cp.differentials || '').trim().slice(0, 1000),
        toneOfVoice: String(cp.toneOfVoice || '').trim().slice(0, 500),
        blacklist: cleanList(cp.blacklist),
        forbiddenJargon: cleanList(cp.forbiddenJargon),
        serviceRules: String(cp.serviceRules || '').trim().slice(0, 1200),
        businessHours: String(cp.businessHours || '').trim().slice(0, 240),
        updatedAt: now,
      });
      // A empresa da rede nasce como "Minha Empresa" antes de existir conta: o nome digitado aqui vale para ela.
      const nomeEmpresa = String(cp.companyName || '').trim().slice(0, 120);
      if (nomeEmpresa.length >= 2) {
        const principal = redeDb.prepare('SELECT empresa_id FROM rede_unidades WHERE id = ?').get(ID_UNIDADE_PRINCIPAL);
        if (principal) {
          redeDb
            .prepare('UPDATE rede_empresas SET nome = ?, segmento = ?, atualizado_em = ? WHERE id = ?')
            .run(nomeEmpresa, String(cp.segment || '').trim().slice(0, 120), now, principal.empresa_id);
        }
      }
    }

    const token = createSession(id, req);
    setSessionCookie(req, res, token);
    logAudit('setup', req, email, 'Conta administradora criada');
    return res.json({ ok: true, user: { id, name, email, role: 'admin' } });
  });

  app.post('/api/auth/login', authRateLimiter, (req, res) => {
    if (!hasAnyUser()) {
      return res.status(400).json({ error: 'Nenhuma conta cadastrada ainda. Crie a conta inicial.' });
    }
    const email = String(req.body?.email || '').trim().toLowerCase();
    const password = String(req.body?.password || '');
    const lim = limiteDeSenha(`login:${email}`);
    if (lim.bloqueadoPor) {
      logAudit('login_bloqueado', req, email, 'Muitas falhas nesta conta');
      return muitasFalhas(res, lim.bloqueadoPor);
    }
    const user = redeDb.prepare('SELECT * FROM auth_users WHERE email = ?').get(email);
    if (!user || !user.ativo || !verifyPassword(password, user.password_hash)) {
      lim.falhou();
      logAudit('login_fail', req, email, 'Credenciais inválidas');
      return res.status(401).json({ error: 'E-mail ou senha incorretos.' });
    }
    lim.acertou();
    const token = createSession(user.id, req);
    setSessionCookie(req, res, token);
    logAudit('login_ok', req, user.email, 'Login realizado');
    return res.json({
      ok: true,
      user: { id: user.id, name: user.name, email: user.email, role: user.role },
    });
  });

  app.post('/api/auth/logout', (req, res) => {
    const cookies = parseCookies(req);
    const rawToken = cookies[SESSION_COOKIE];
    if (rawToken) {
      redeDb.prepare('DELETE FROM auth_sessions WHERE token_hash = ?').run(sha256(rawToken));
    }
    clearSessionCookie(req, res);
    logAudit('logout', req, req.authUser?.email || null, 'Sessão encerrada');
    return res.json({ ok: true });
  });

  app.post('/api/auth/logout-all', (req, res) => {
    if (!req.authUser) return res.status(401).json({ error: 'Não autenticado.' });
    redeDb.prepare('DELETE FROM auth_sessions WHERE user_id = ?').run(req.authUser.id);
    clearSessionCookie(req, res);
    logAudit('logout_all', req, req.authUser.email, 'Todas as sessões encerradas');
    return res.json({ ok: true });
  });

  app.post('/api/auth/change-password', authRateLimiter, (req, res) => {
    if (!req.authUser) return res.status(401).json({ error: 'Não autenticado.' });
    const currentPassword = String(req.body?.currentPassword || '');
    const newPassword = String(req.body?.newPassword || '');
    const user = redeDb.prepare('SELECT * FROM auth_users WHERE id = ?').get(req.authUser.id);
    if (!conferirSenhaDaPessoa(req, res, currentPassword, user?.password_hash, 'Senha atual incorreta.')) return;
    const pwdErr = validatePasswordStrength(newPassword);
    if (pwdErr) return res.status(400).json({ error: pwdErr });

    redeDb.prepare('UPDATE auth_users SET password_hash = ?, updated_at = ? WHERE id = ?').run(
      hashPassword(newPassword),
      new Date().toISOString(),
      user.id
    );
    // Revoke all other sessions
    redeDb.prepare('DELETE FROM auth_sessions WHERE user_id = ? AND id != ?').run(user.id, req.authUser.sessionId || '');
    logAudit('password_change', req, user.email, 'Senha alterada e outras sessões revogadas');
    return res.json({ ok: true });
  });

  app.get('/api/auth/audit', (req, res) => {
    if (!req.authUser) return res.status(401).json({ error: 'Não autenticado.' });
    // O registro de login é da rede inteira: só o dono vê.
    if (!ehDono(req.authUser)) return res.status(403).json({ error: 'Só o dono da rede vê o registro de acessos.' });
    const items = redeDb
      .prepare('SELECT id, event, email, ip, detail, created_at FROM auth_audit_log ORDER BY created_at DESC LIMIT 30')
      .all();
    return res.json({ items });
  });
}
