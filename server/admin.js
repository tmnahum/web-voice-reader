import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';

export function installAdmin(app, password) {
  const sessions = new Map();
  const attempts = new Map();
  const lifetime = 8 * 60 * 60 * 1000;
  const digest = value => createHash('sha256').update(value).digest();
  const expected = password ? digest(password) : null;
  const token = req => /(?:^|;\s*)voicesite_admin=([a-f0-9]{64})(?:;|$)/.exec(req.headers.cookie || '')?.[1];
  let nextPrune = 0;
  const prune = () => {
    if (Date.now() < nextPrune) return;
    nextPrune = Date.now() + 60_000;
    for (const [key, expiry] of sessions) if (expiry <= Date.now()) sessions.delete(key);
    for (const [key, value] of attempts) if (value.until <= Date.now()) attempts.delete(key);
  };
  const sameOrigin = (req, res, next) => {
    if (req.headers['sec-fetch-site'] === 'cross-site' || (req.headers.origin && ![`http://${req.headers.host}`, `https://${req.headers.host}`].includes(req.headers.origin))) return res.status(403).json({error: 'Cross-origin admin requests are not allowed.'});
    next();
  };
  const cookieOptions = req => ({httpOnly: true, sameSite: 'strict', secure: req.secure || req.headers['x-forwarded-proto'] === 'https', path: '/api'});
  app.use('/api/admin', (req, res, next) => { res.set('Cache-Control', 'no-store'); next(); });
  app.post('/api/admin/login', sameOrigin, (req, res) => {
    prune();
    if (!expected) return res.status(503).json({error: 'Admin access is not configured. Set ADMIN_PASSWORD on the server.'});
    const key = req.ip || req.socket.remoteAddress;
    const previous = attempts.get(key);
    const attempt = previous?.until > Date.now() ? previous : {count: 0, until: Date.now() + 15 * 60 * 1000};
    if (attempt.count >= 10) return res.set('Retry-After',String(Math.max(1,Math.ceil((attempt.until-Date.now())/1000)))).status(429).json({error: 'Too many sign-in attempts. Try again in 15 minutes.'});
    if (typeof req.body?.password !== 'string' || !timingSafeEqual(digest(req.body.password), expected)) {
      attempt.count++; attempts.set(key, attempt);
      if (attempts.size > 10000) attempts.delete(attempts.keys().next().value);
      return res.status(401).json({error: 'Incorrect admin password.'});
    }
    attempts.delete(key);
    sessions.delete(token(req));
    const session = randomBytes(32).toString('hex');
    sessions.set(session, Date.now() + lifetime);
    if (sessions.size > 1000) sessions.delete(sessions.keys().next().value);
    res.cookie('voicesite_admin', session, {...cookieOptions(req), maxAge: lifetime}).json({ok: true});
  });
  app.post('/api/admin/logout', sameOrigin, (req, res) => {
    sessions.delete(token(req));
    res.clearCookie('voicesite_admin', cookieOptions(req)).json({ok: true});
  });
  function authorized(req) {
    return Boolean(expected && sessions.get(token(req)) > Date.now());
  }
  function requireAdmin(req, res, next) {
    res.set('Cache-Control', 'no-store');
    if (!authorized(req)) return res.status(401).json({error: 'Sign in with the admin password to view the global archive.'});
    next();
  }
  requireAdmin.authorized = authorized;
  return requireAdmin;
}
